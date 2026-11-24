const IMAGE_CACHE_KEY = 'SHIFT_IMAGE_MAP_V6';   // V6: preparingFiles（「準備中」で始まる画像の一覧）を追加
const IMAGE_FOLDER_MAX_DEPTH = 5;
const IMAGE_CACHE_MAX_BYTES = 95 * 1024;

const ImageService = {
  refreshCache() {
    const config = ConfigService.getConfig();
    const data = this.getDriveImagesRaw_();
    const imageCount = data.imageFiles ? data.imageFiles.length : Object.keys(data.imageMap).length;
    const cacheResult = this.putCache_(data, config);
    LogService.operation('画像キャッシュ更新', '', '', '', '', 'imageCount=' + imageCount + ', folderCount=' + data.folderCount + ', cached=' + cacheResult.cached, '成功', cacheResult.reason || '');
    return {
      success: true,
      cached: cacheResult.cached,
      cacheReason: cacheResult.reason || '',
      imageCount,
      hasPreparingImage: !!data.preparingImageId,
      folderCount: data.folderCount,
      fileCount: data.fileCount,
      folderIds: data.folderIds,
      folderErrors: data.folderErrors
    };
  },

  getDriveImagesCached() {
    const cache = CacheService.getScriptCache();
    const cached = cache.get(IMAGE_CACHE_KEY);
    if (cached) {
      try {
        return JSON.parse(cached);
      } catch (err) {
        cache.remove(IMAGE_CACHE_KEY);
      }
    }

    const config = ConfigService.getConfig();
    const data = this.getDriveImagesRaw_();
    this.putCache_(data, config);   // キャッシュ保存に失敗してもデータは返す
    return data;
  },

  // CacheService は 1 値 100KB まで。超過・例外時はキャッシュせず続行する（毎回 Drive を走査するため遅くなる）。
  putCache_(data, config) {
    const json = JSON.stringify(data);
    const bytes = Utilities.newBlob(json).getBytes().length;
    if (bytes > IMAGE_CACHE_MAX_BYTES) {
      this.warnCacheOnce_('size', 'imageCacheBytes=' + bytes);
      return { cached: false, reason: 'TOO_LARGE(' + bytes + 'bytes)' };
    }
    try {
      CacheService.getScriptCache().put(IMAGE_CACHE_KEY, json, Number(config.IMAGE_CACHE_SECONDS || DEFAULT_CONFIG.IMAGE_CACHE_SECONDS));
      return { cached: true };
    } catch (err) {
      this.warnCacheOnce_('put', Utils.errorMessage(err));
      return { cached: false, reason: 'PUT_FAILED' };
    }
  },

  // 同じ警告でエラーログを埋めないよう、1時間に1回だけ記録する
  warnCacheOnce_(kind, detail) {
    try {
      const cache = CacheService.getScriptCache();
      const flag = 'IMAGE_CACHE_WARN_' + kind;
      if (cache.get(flag)) return;
      cache.put(flag, '1', 3600);
    } catch (err) {
      // キャッシュ自体が使えない場合も記録だけは試みる
    }
    LogService.error('ImageService.cache', Utils.apiError('IMAGE_CACHE_SKIPPED', '画像キャッシュを保存できませんでした: ' + kind), { detail });
  },

  getDataUrl(fileId) {
    if (!fileId) return '';
    const blob = DriveApp.getFileById(fileId).getBlob();
    return 'data:' + blob.getContentType() + ';base64,' + Utilities.base64Encode(blob.getBytes());
  },

  getThumbnailUrl(fileId, size) {
    if (!fileId) return '';
    const safeSize = size || 'w240';
    return 'https://drive.google.com/thumbnail?id=' + encodeURIComponent(fileId) + '&sz=' + encodeURIComponent(safeSize);
  },

  // Phase 1.5: 店舗×日付の保存データを対象にチェック（旧 画像生成 シートは参照しない）
  checkImages(store, date, ctx) {
    const target = Utils.requireStoreAndIsoDate(store, date);
    const config = ConfigService.getConfig();
    const saved = ShiftRepository.readCommitted(target.store, target.date);
    const imageData = this.getDriveImagesCached();
    const storeFinder = ShiftService.storeImageFinder_(target.store);   // 出勤先店舗のフォルダにあれば未登録にしない
    const missingNames = saved.rows
      .filter(row => {
        if (row.imageFileId) return false;
        const id = this.findImageIdForCast_(imageData.imageMap || {}, row.castName);
        if (id && !storeFinder.isOtherStoreFile(id)) return false;   // 共通フォルダ（他店舗のフォルダ分は除く）
        return !storeFinder.find(row.castName);
      })
      .map(row => row.castName);

    if (missingNames.length) {
      const now = Utils.now();
      const rows = missingNames.map(name => [now, '画像未登録', name, target.store + ' / ' + target.date + ' : Drive内に同名画像がありません']);
      SpreadsheetService.appendRows(config.SHEET_IMAGE_CHECK, rows);
    }

    LogService.audit({ action: '画像未登録チェック', store: target.store, date: target.date, revision: saved.revision,
      user: ctx && ctx.user, userLabel: ctx && ctx.userLabel, result: '成功', detail: 'missingCount=' + missingNames.length });
    return { success: true, store: target.store, date: target.date, missingCount: missingNames.length, missingNames };
  },

  findImageIdForCast(imageMap, castName) {
    return this.findImageIdForCast_(imageMap, castName);
  },

  getImageStatusForCast(imageData, castName) {
    const imageMap = imageData && imageData.imageMap ? imageData.imageMap : {};
    if (this.findImageIdForCast_(imageMap, castName)) return '登録済み';
    if (imageData && imageData.preparingImageId) return '準備中';
    return '未登録';
  },

  getImageIdForCast(imageData, castName) {
    const imageMap = imageData && imageData.imageMap ? imageData.imageMap : {};
    return this.findImageIdForCast_(imageMap, castName) || (imageData && imageData.preparingImageId ? imageData.preparingImageId : '');
  },

  getDriveImagesRaw_() {
    const config = ConfigService.getConfig();
    const folderIds = this.getImageFolderIds_(config);
    const imageMap = {};
    const state = { preparingImageId: '', imageFiles: [], imageFileIds: {}, preparingFiles: [] };
    const folderErrors = [];
    const rootErrors = [];
    const seenFolders = {};
    const stats = { folderCount: 0, fileCount: 0 };

    folderIds.forEach(folderId => {
      try {
        const folder = DriveApp.getFolderById(folderId);
        this.scanImageFolder_(folder, imageMap, state, folderErrors, seenFolders, stats, 0);
      } catch (err) {
        rootErrors.push({ folderId, message: Utils.errorMessage(err) });
        folderErrors.push({ folderId, message: Utils.errorMessage(err) });
        LogService.error('ImageService.getDriveImagesRaw', err, { folderId });
      }
    });

    if (folderIds.length && rootErrors.length === folderIds.length) {
      throw new Error('画像フォルダを読み込めません: ' + rootErrors.map(item => item.folderId).join(', '));
    }

    return {
      imageMap,
      preparingImageId: state.preparingImageId,
      imageFiles: state.imageFiles,
      preparingFiles: state.preparingFiles,
      folderIds,
      folderErrors,
      folderCount: stats.folderCount,
      fileCount: stats.fileCount
    };
  },

  scanImageFolder_(folder, imageMap, state, folderErrors, seenFolders, stats, depth) {
    const folderId = folder.getId();
    if (seenFolders[folderId]) return;
    seenFolders[folderId] = true;
    stats.folderCount += 1;

    const files = folder.getFiles();
    while (files.hasNext()) {
      const file = files.next();
      stats.fileCount += 1;
      this.addImageFile_(file, imageMap, state);
    }

    if (depth >= IMAGE_FOLDER_MAX_DEPTH) return;

    const folders = folder.getFolders();
    while (folders.hasNext()) {
      const childFolder = folders.next();
      try {
        this.scanImageFolder_(childFolder, imageMap, state, folderErrors, seenFolders, stats, depth + 1);
      } catch (err) {
        const childFolderId = this.getDriveItemId_(childFolder);
        folderErrors.push({ folderId: childFolderId, message: Utils.errorMessage(err) });
        LogService.error('ImageService.scanImageFolder', err, { folderId: childFolderId });
      }
    }
  },

  addImageFile_(file, imageMap, state) {
    const fileId = file.getId();
    const baseName = Utils.stripExtension(file.getName()).trim();
    const keys = this.getImageNameKeys_(baseName);
    // 「準備中」で始まる画像（準備中秋葉店 など）は店舗の準備中画像の候補として別に記録（従来の扱いは変えない）
    if (this.normalizeImageKey_(baseName).indexOf('準備中') === 0 && !state.preparingFiles.some(f => f.fileId === fileId)) {
      state.preparingFiles.push({ fileId, name: baseName });
    }
    if (keys.indexOf('準備中') !== -1) {
      if (!state.preparingImageId) state.preparingImageId = fileId;
      return;
    }

    if (!state.imageFileIds[fileId]) {
      state.imageFileIds[fileId] = true;
      state.imageFiles.push({
        fileId,
        name: baseName
      });
    }

    keys.forEach(key => this.setImageMapKey_(imageMap, key, fileId));
  },

  getDriveItemId_(item) {
    try {
      return item.getId();
    } catch (err) {
      return '';
    }
  },

  getImageFolderIds_(config) {
    // 既定値は ConfigService.getConfig で決まる（テスト環境では本番フォルダへフォールバックしない）
    const rawValues = [
      config.DRIVE_IMAGE_FOLDER_ID || '',
      config.DRIVE_IMAGE_FOLDER_IDS || ''
    ];
    const seen = {};
    const folderIds = [];

    rawValues
      .join('\n')
      .split(/[\s,;]+/)
      .map(value => this.extractFolderId_(value))
      .filter(Boolean)
      .forEach(folderId => {
        if (seen[folderId]) return;
        seen[folderId] = true;
        folderIds.push(folderId);
      });

    return folderIds;
  },

  extractFolderId_(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const folderMatch = text.match(/\/folders\/([A-Za-z0-9_-]+)/);
    if (folderMatch) return folderMatch[1];
    const idMatch = text.match(/[?&]id=([A-Za-z0-9_-]+)/);
    if (idMatch) return idMatch[1];
    return text;
  },

  getImageNameKeys_(baseName) {
    const variants = [
      baseName,
      this.normalizeImageKey_(baseName),
      this.stripImageMetaSuffix_(baseName),
      this.stripImageMetaSuffix_(this.normalizeImageKey_(baseName))
    ];
    const keys = [];

    variants.forEach(value => {
      const raw = String(value || '').trim();
      const normalized = SiftService.normalizeCastName(raw) || Utils.normalize(raw);
      [raw, normalized, this.stripImageMetaSuffix_(normalized), this.findKnownCastPrefix_(normalized)]
        .filter(Boolean)
        .forEach(key => {
          if (keys.indexOf(key) === -1) keys.push(key);
        });
    });

    return keys;
  },

  normalizeImageKey_(value) {
    return String(value || '')
      .replace(/[\u00AD\u200B-\u200F\u2028\u2029\u202A-\u202E\u2060-\u2064\uFE00-\uFE0F\uFEFF]/g, '')
      .replace(/[@＠].*/, '')
      .replace(/\s+/g, '')
      .replace(/　+/g, '')
      .replace(/[_＿\-‐‑‒–—―]+$/g, '')
      .trim();
  },

  stripImageMetaSuffix_(value) {
    return String(value || '')
      .replace(/[\s　]*[\(（［\[].*?[\)）］\]]$/g, '')
      .replace(/[\s　]*[-_＿ ]*(copy|コピー)$/i, '')
      .replace(/[\s　]*[-_＿ ]*[0-9０-９]+$/g, '')
      .replace(/[_＿\-‐‑‒–—―]+$/g, '')
      .trim();
  },

  findKnownCastPrefix_(value) {
    const text = String(value || '').trim();
    if (!text) return '';
    const sortedNames = CAST_MASTER.slice().sort((a, b) => b.length - a.length);
    for (let i = 0; i < sortedNames.length; i += 1) {
      const name = sortedNames[i];
      if (text === name || text.indexOf(name) === 0) return name;
    }
    return '';
  },

  setImageMapKey_(imageMap, key, fileId) {
    if (key && !imageMap[key]) imageMap[key] = fileId;
  },

  getImageOptions(imageData, size) {
    const imageFiles = imageData && Array.isArray(imageData.imageFiles) ? imageData.imageFiles : [];
    return imageFiles
      .map(file => ({
        fileId: file.fileId,
        name: file.name,
        imageUrl: this.getThumbnailUrl(file.fileId, size || 'w120')
      }))
      .sort((a, b) => a.name.localeCompare(b.name, 'ja'));
  },

  isKnownImageFileId(imageData, fileId) {
    const target = String(fileId || '').trim();
    if (!target) return true;
    const imageFiles = imageData && Array.isArray(imageData.imageFiles) ? imageData.imageFiles : [];
    return imageFiles.some(file => file.fileId === target);
  },

  getImageNameForFileId(imageData, fileId) {
    const target = String(fileId || '').trim();
    if (!target) return '';
    const imageFiles = imageData && Array.isArray(imageData.imageFiles) ? imageData.imageFiles : [];
    const found = imageFiles.find(file => file.fileId === target);
    return found ? found.name : '';
  },

  findImageIdForCast_(imageMap, castName) {
    const rawName = String(castName || '').trim();
    const normalizedName = SiftService.normalizeCastName(rawName) || Utils.normalize(rawName);
    const normalizedImageKey = this.normalizeImageKey_(rawName);
    return imageMap[rawName] || imageMap[normalizedName] || imageMap[normalizedImageKey] || '';
  }
};
