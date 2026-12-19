const { app, BrowserWindow, ipcMain, dialog, shell } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execSync } = require('child_process');
const { manualSession } = require('./facebook-health');
const { activeBrowsers, latestScreenshots } = require('./playwright-runner');
const { startAutomationTask, stopTask, getRunningTasks, scanFacebookPostsLocal } = require('./automation-runner');

// Đăng ký custom protocol topify:// cho desktop deep linking (OAuth callback, etc.)
if (process.defaultApp) {
  if (process.argv.length >= 2) {
    app.setAsDefaultProtocolClient('topify', process.execPath, [path.resolve(process.argv[1])]);
  }
} else {
  app.setAsDefaultProtocolClient('topify');
}

let mainWindow;
let pendingDeepLink = null;

function dispatchDeepLink(rawUrl) {
  console.log('[Electron DeepLink] Dispatching URL:', rawUrl);
  if (!rawUrl || typeof rawUrl !== 'string' || !rawUrl.startsWith('topify://')) return;

  if (mainWindow) {
    if (mainWindow.isMinimized()) mainWindow.restore();
    if (!mainWindow.isVisible()) mainWindow.show();
    mainWindow.focus();
  }

  let provider = '';
  let status = 'success';
  try {
    const urlObj = new URL(rawUrl);
    provider = urlObj.searchParams.get('provider') || '';
    if (rawUrl.includes('oauth-error')) {
      status = 'error';
    }
  } catch (e) {
    console.warn('[Electron DeepLink] URL parse error:', e);
  }

  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('deep-link', { url: rawUrl, provider, status });
    mainWindow.webContents.executeJavaScript(`
      try {
        window.dispatchEvent(new CustomEvent('oauth-complete', { 
          detail: { provider: ${JSON.stringify(provider)}, status: ${JSON.stringify(status)}, url: ${JSON.stringify(rawUrl)} } 
        }));
      } catch (err) {}
    `).catch(() => {});
  }
}

function handleDeepLink(rawUrl) {
  console.log('[Electron DeepLink] Received URL:', rawUrl);
  if (!mainWindow || mainWindow.isDestroyed() || mainWindow.webContents.isLoading()) {
    pendingDeepLink = rawUrl;
    return;
  }
  dispatchDeepLink(rawUrl);
}

// Single instance lock để xử lý deep-link trên Windows / Linux khi app đã mở
const gotTheLock = app.requestSingleInstanceLock();

if (!gotTheLock) {
  app.quit();
} else {
  app.on('second-instance', (event, commandLine) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
    const deepLinkUrl = commandLine.find(arg => arg.startsWith('topify://'));
    if (deepLinkUrl) {
      handleDeepLink(deepLinkUrl);
    }
  });

  // macOS open-url
  app.on('open-url', (event, url) => {
    event.preventDefault();
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      if (!mainWindow.isVisible()) mainWindow.show();
      mainWindow.focus();
    }
    handleDeepLink(url);
  });
}

function createWindow() {
  const iconPath = path.join(__dirname, 'build', 'icon.png');
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 800,
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true
    }
  });

  // Tải giao diện Web (Development: Vite Dev Server, Production: File Build)
  const isDev = process.argv.includes('--dev');
  
  if (isDev) {
    // Chạy Vite dev server ở port 5173
    mainWindow.loadURL('http://localhost:5173');
    // Mở dev tools nếu cần
    // mainWindow.webContents.openDevTools();
    
    // Thêm logic tự động tải lại nếu Vite server chưa sẵn sàng (giúp tránh lỗi màn hình trắng)
    mainWindow.webContents.on('did-fail-load', (e, errorCode, errorDescription, validatedURL) => {
      if (validatedURL.includes('localhost:5173')) {
        console.log('[Electron] Vite server chưa sẵn sàng, đang thử lại...');
        setTimeout(() => {
          mainWindow.loadURL('http://localhost:5173');
        }, 1000);
      }
    });
  } else {
    // Trong môi trường Production, load file index.html đã build từ thư mục frontend/dist
    mainWindow.loadFile(path.join(__dirname, 'frontend/dist/index.html'));
  }

  // Quản lý popup OAuth (như Facebook/Google login)
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    // Với Google/YouTube/Facebook OAuth: luôn mở bằng trình duyệt hệ thống
    if (url.includes('accounts.google.com') || url.includes('/api/social/google') || url.includes('facebook.com') || url.includes('/api/social/meta')) {
      shell.openExternal(url);
      return { action: 'deny' };
    }

    return { 
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 600,
        height: 700,
        center: true,
        autoHideMenuBar: true,
        title: 'Topify - Xác thực liên kết',
        webPreferences: {
          nodeIntegration: false,
          contextIsolation: true,
        }
      }
    };
  });

  mainWindow.webContents.on('did-create-window', (childWindow) => {
    // Override User-Agent sang chuẩn Google Chrome độc lập
    childWindow.webContents.setUserAgent(
      'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
    );
    // Bắt nếu có chuyển hướng tới OAuth trong popup con thì đưa ra trình duyệt ngoài
    childWindow.webContents.on('will-navigate', (event, navUrl) => {
      if (navUrl.includes('accounts.google.com') || navUrl.includes('/api/social/google') || navUrl.includes('facebook.com') || navUrl.includes('/api/social/meta')) {
        event.preventDefault();
        shell.openExternal(navUrl);
        childWindow.close();
      }
    });
    childWindow.webContents.on('will-redirect', (event, navUrl) => {
      if (navUrl.includes('accounts.google.com') || navUrl.includes('/api/social/google') || navUrl.includes('facebook.com') || navUrl.includes('/api/social/meta')) {
        event.preventDefault();
        shell.openExternal(navUrl);
        childWindow.close();
      }
    });
    childWindow.on('closed', () => {
      // Khi cửa sổ OAuth đóng, phát sự kiện oauth-complete và làm mới dữ liệu
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.executeJavaScript('window.dispatchEvent(new Event("oauth-complete"));').catch(() => {});
      }
    });
  });

  // Bắt console.log từ browser in ra terminal
  mainWindow.webContents.on('console-message', (event, level, message, line, sourceId) => {
    console.log(`[Browser Console] ${message} (at ${sourceId}:${line})`);
  });

  // Giám sát các lượt tải xuống từ trình duyệt Chromium
  mainWindow.webContents.session.on('will-download', (event, item) => {
    console.log('[Electron will-download] Bắt đầu tải:', item.getURL(), 'File:', item.getFilename());
    item.on('updated', (event, state) => {
      if (state === 'interrupted') {
        console.warn('[Electron will-download] Quá trình tải bị gián đoạn:', item.getFilename());
      } else if (state === 'progressing') {
        if (!item.isPaused()) {
          console.log(`[Electron will-download] ${item.getFilename()}: ${item.getReceivedBytes()}/${item.getTotalBytes()} bytes`);
        }
      }
    });
    item.once('done', (event, state) => {
      if (state === 'completed') {
        console.log('[Electron will-download] Đã tải xong:', item.getSavePath());
      } else {
        console.error(`[Electron will-download] Tải thất bại (${state}):`, item.getFilename());
      }
    });
  });

  mainWindow.webContents.on('did-finish-load', () => {
    if (pendingDeepLink) {
      const urlToProcess = pendingDeepLink;
      pendingDeepLink = null;
      setTimeout(() => dispatchDeepLink(urlToProcess), 600);
    }
  });
}

app.whenReady().then(() => {
  // Chuẩn hóa User-Agent toàn app sang Chrome để tương thích hoàn toàn với Google APIs
  app.userAgentFallback = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

  if (process.platform === 'darwin' && app.dock) {
    const dockIcon = path.join(__dirname, 'build', 'icon.png');
    if (fs.existsSync(dockIcon)) {
      try {
        app.dock.setIcon(dockIcon);
      } catch (e) {
        console.warn('[Electron Dock Icon] Failed to set dock icon:', e);
      }
    }
  }

  createWindow();

  // Windows: Xử lý deep link nếu app được mở lần đầu bằng protocol topify://
  if (process.platform === 'win32') {
    const startUrl = process.argv.find(arg => arg.startsWith('topify://'));
    if (startUrl) {
      handleDeepLink(startUrl);
    }
  }

  // Background Scheduler: Tự động kiểm tra và kích hoạt đăng các bài viết đã đến giờ hẹn
  const triggerScheduledPosts = () => {
    try {
      const http = require('http');
      const req = http.request('http://localhost:3000/api/cron/publish-scheduled', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        timeout: 5000,
      }, (res) => {
        res.resume();
      });
      req.on('error', () => {
        // Next.js server có thể chưa bật hoặc đang khởi động, bỏ qua lỗi im lặng
      });
      req.end();
    } catch (e) {
      // bỏ qua lỗi
    }
  };

  setTimeout(triggerScheduledPosts, 3000);
  const cronTimer = setInterval(triggerScheduledPosts, 20000);
  if (cronTimer.unref) cronTimer.unref();

  app.on('activate', function () {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', function () {
  if (process.platform !== 'darwin') app.quit();
});

// Lắng nghe sự kiện từ giao diện Web
ipcMain.handle('run-facebook-login', async (event, accountData) => {
  try {
    return await manualSession(accountData);
  } catch (error) {
    return { success: false, error: error.healthError ? error.message : 'Không truy cập được Facebook. Hãy kiểm tra trình duyệt và kết nối proxy.' };
  }
});

ipcMain.handle('start-automation-task', async (event, taskData) => {
  try {
    console.log('[Electron IPC] Bắt đầu chạy Tự động hoá cho Task:', taskData.taskId);
    const onProgress = (data) => {
      try {
        if (event.sender && !event.sender.isDestroyed()) {
          event.sender.send('automation-progress', data);
        }
      } catch (e) {
        console.warn('[Electron IPC] Lỗi gửi automation-progress:', e.message);
      }
    };
    const result = await startAutomationTask({ ...taskData, onProgress });
    return result;
  } catch (error) {
    console.error('[Electron IPC] Lỗi automation:', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('stop-automation-task', async (event, { taskId, profileIds }) => {
  try {
    console.log(`[Electron IPC] Yêu cầu dừng Tự động hoá cho Task ${taskId}, profiles:`, profileIds);
    if (taskId) {
      await stopTask(taskId, profileIds);
    }
    
    return { success: true };
  } catch (error) {
    console.error('[Electron IPC] Lỗi khi dừng task:', error.message);
    return { success: false, error: error.message };
  }
});

ipcMain.handle('get-running-automation-tasks', async () => {
  try {
    const list = getRunningTasks ? getRunningTasks() : [];
    return { success: true, runningTaskIds: list };
  } catch (error) {
    return { success: false, runningTaskIds: [] };
  }
});

ipcMain.handle('scan-facebook-posts', async (event, scanData) => {
  try {
    console.log('[Electron IPC] Quét bài viết Facebook cục bộ cho:', scanData?.targetUrl);
    return await scanFacebookPostsLocal({
      ...scanData,
      onProgress: counts => {
        if (!event.sender.isDestroyed()) event.sender.send('facebook-scan-progress', { scanId: scanData?.scanId, ...counts });
      },
    });
  } catch (error) {
    console.error('[Electron IPC] Lỗi scan-facebook-posts:', error.message);
    return { success: false, posts: [], error: error.message };
  }
});

// Giám sát trạng thái & hình ảnh chụp trực tiếp từ các trình duyệt đang chạy
ipcMain.handle('get-active-browsers', async () => {
  try {
    const list = [];
    for (const [profileId, browser] of activeBrowsers.entries()) {
      if (browser.manualSession) {
        list.push({ profileId, status: 'RUNNING', title: 'Phiên đăng nhập thủ công', screenshot: null, url: '' });
        continue;
      }
      let cached = latestScreenshots ? latestScreenshots.get(profileId) : null;
      let screenshot = cached?.screenshot || null;
      let url = cached?.url || '';
      let title = cached?.title || '';

      // Nếu chưa có screenshot hoặc đã quá 4 giây chưa cập nhật, thử chụp nhanh ngay lập tức
      if (browser && (!screenshot || (Date.now() - (cached?.timestamp || 0)) > 4000)) {
        try {
          const pages = await browser.pages();
          let page = pages.find(p => p.url().includes('facebook.com') && !p.isClosed()) || pages.find(p => !p.isClosed());
          if (page && !page.isClosed()) {
            url = page.url();
            title = await page.title().catch(() => 'Facebook');
            const buffer = await page.screenshot({ type: 'jpeg', quality: 50, timeout: 3000 }).catch(() => null);
            if (buffer) {
              screenshot = `data:image/jpeg;base64,${buffer.toString('base64')}`;
              if (latestScreenshots) {
                latestScreenshots.set(profileId, { screenshot, url, title, timestamp: Date.now() });
              }
            }
          }
        } catch (e) {
          // Bỏ qua lỗi chụp để không ảnh hưởng
        }
      }

      list.push({
        profileId,
        status: 'RUNNING',
        url,
        title,
        screenshot,
        timestamp: cached?.timestamp || Date.now()
      });
    }
    return list;
  } catch (err) {
    console.error('[Electron IPC] Lỗi get-active-browsers:', err);
    return [];
  }
});

// Đóng một trình duyệt cụ thể theo profileId từ màn hình Live Monitor
ipcMain.handle('close-active-browser', async (event, profileId) => {
  try {
    const browser = activeBrowsers.get(profileId);
    if (browser) {
      await browser.close().catch(() => {});
      activeBrowsers.delete(profileId);
      if (latestScreenshots) latestScreenshots.delete(profileId);
      return { success: true };
    }
    return { success: false, error: 'Trình duyệt không tồn tại hoặc đã đóng' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Tự động tải video, đóng dấu Watermark và Đăng bài lên Facebook Group bằng các profile cục bộ
ipcMain.handle('post-facebook-group', async (event, { videoUrl, groupUrl, caption, watermarkText, accounts, profileIds, authToken, workspaceId }) => {
  let rawVideoPath = '';
  let finalVideoPath = '';
  
  try {
    if (!videoUrl || !groupUrl) {
      return { success: false, error: 'Thiếu đường dẫn Video hoặc Link Group Facebook' };
    }
    if (!profileIds || profileIds.length === 0) {
      return { success: false, error: 'Vui lòng chọn ít nhất một tài khoản Facebook để đăng bài' };
    }

    const tmpDir = path.join(os.tmpdir(), 'topify-autopost');
    if (!fs.existsSync(tmpDir)) {
      fs.mkdirSync(tmpDir, { recursive: true });
    }

    const fileId = `${Date.now()}-${Math.random().toString(36).substring(2, 8)}`;
    rawVideoPath = path.join(tmpDir, `${fileId}_raw.mp4`);
    finalVideoPath = rawVideoPath;

    // Bước 1: Tải video từ videoUrl
    console.log(`[IPC AutoPost] Đang tải video từ: ${videoUrl}`);
    mainWindow?.webContents?.send('autopost-status', { step: 'downloading', message: 'Đang tải video nguồn về máy...' });

    const fetchStream = async (targetUrl) => {
      const response = await fetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': '*/*'
        }
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      return response;
    };

    let response;
    try {
      response = await fetchStream(videoUrl);
    } catch (err) {
      console.warn('[IPC AutoPost] Tải trực tiếp lỗi, thử qua proxy-download...');
      const proxyUrl = `https://topify.vn/api/proxy-download?url=${encodeURIComponent(videoUrl)}&filename=video.mp4`;
      response = await fetchStream(proxyUrl);
    }

    const fileStream = fs.createWriteStream(rawVideoPath);
    for await (const chunk of response.body) {
      fileStream.write(chunk);
    }
    await new Promise((resolve, reject) => {
      fileStream.end((err) => (err ? reject(err) : resolve()));
    });
    console.log(`[IPC AutoPost] ✅ Đã tải video thành công: ${rawVideoPath}`);

    // Bước 2: Xử lý Watermark nếu có
    const cleanWatermark = (watermarkText || '').trim();
    if (cleanWatermark && cleanWatermark.toLowerCase() !== 'none') {
      mainWindow?.webContents?.send('autopost-status', { step: 'watermarking', message: `Đang đóng dấu watermark "${cleanWatermark}"...` });
      const watermarkedPath = path.join(tmpDir, `${fileId}_watermarked.mp4`);
      
      try {
        let ffmpegBin = '';
        try {
          ffmpegBin = require('@ffmpeg-installer/ffmpeg').path;
        } catch (e) {}
        if (!ffmpegBin || !fs.existsSync(ffmpegBin)) {
          ffmpegBin = ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg'].find(p => fs.existsSync(p)) || 'ffmpeg';
        }
        const possibleFonts = [
          '/System/Library/Fonts/Supplemental/Arial.ttf',
          '/System/Library/Fonts/Helvetica.ttc',
          '/Library/Fonts/Arial.ttf',
          '/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf',
          'C:\\Windows\\Fonts\\arial.ttf'
        ];
        const foundFont = possibleFonts.find(p => fs.existsSync(p));
        const fontParam = foundFont ? `fontfile='${foundFont}':` : '';
        const safeText = cleanWatermark.replace(/'/g, "\\'").replace(/:/g, '\\:');
        
        execSync(`"${ffmpegBin}" -y -i "${rawVideoPath}" -vf "drawtext=${fontParam}text='${safeText}':x=20:y=20:fontsize=32:fontcolor=white:shadowcolor=black:shadowx=2:shadowy=2" -c:a copy -preset fast "${watermarkedPath}"`, { stdio: 'pipe' });
        
        if (fs.existsSync(watermarkedPath) && fs.statSync(watermarkedPath).size > 0) {
          finalVideoPath = watermarkedPath;
          console.log(`[IPC AutoPost] ✅ Đã đóng dấu watermark thành công: ${watermarkedPath}`);
        }
      } catch (ffErr) {
        console.warn(`[IPC AutoPost] Đóng dấu watermark thất bại (${ffErr.message}), sử dụng video gốc.`);
        finalVideoPath = rawVideoPath;
      }
    }

    // Bước 3: Đăng bài lên Facebook Group qua automation runner
    mainWindow?.webContents?.send('autopost-status', { step: 'posting', message: `Bắt đầu đăng bài lên Group với ${profileIds.length} tài khoản...` });
    
    const taskRes = await startAutomationTask({
      taskId: `autopost-group-${Date.now()}`,
      actionType: 'fb_post_group', authToken, workspaceId,
      profileIds,
      accounts: accounts || [],
      config: {
        targetUrl: groupUrl,
        groupUrl: groupUrl,
        caption: caption || '',
        mediaPath: finalVideoPath
      }
    });

    mainWindow?.webContents?.send('autopost-status', { step: 'done', message: 'Hoàn tất đăng bài lên Facebook Group!' });
    return taskRes;

  } catch (error) {
    console.error('[IPC AutoPost] Lỗi tổng thể:', error);
    mainWindow?.webContents?.send('autopost-status', { step: 'error', message: `Lỗi: ${error.message}` });
    return { success: false, error: error.message };
  } finally {
    setTimeout(() => {
      try {
        if (rawVideoPath && fs.existsSync(rawVideoPath)) fs.unlinkSync(rawVideoPath);
        if (finalVideoPath && finalVideoPath !== rawVideoPath && fs.existsSync(finalVideoPath)) fs.unlinkSync(finalVideoPath);
      } catch (e) {}
    }, 15000);
  }
});

// Xử lý tải video/file an toàn trực tiếp về máy người dùng
ipcMain.handle('download-file', async (event, { url, filename, title }) => {
  try {
    if (!url) {
      return { success: false, error: 'Thiếu đường dẫn tải video (URL)' };
    }

    const cleanFilename = (filename || `video-${Date.now()}.mp4`).replace(/[/\\?%*:|"<>]/g, '-');
    const ext = path.extname(cleanFilename).replace('.', '') || 'mp4';

    // Mở hộp thoại chọn nơi lưu file của hệ điều hành
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: title || 'Chọn vị trí lưu video tải về',
      defaultPath: cleanFilename,
      filters: [
        { name: 'Video', extensions: [ext, 'mp4', 'mkv', 'webm', 'mov'] },
        { name: 'Âm thanh', extensions: ['mp3', 'm4a', 'wav'] },
        { name: 'Tất cả tệp', extensions: ['*'] }
      ]
    });

    if (canceled || !filePath) {
      console.log('[Electron Download] Người dùng hủy chọn nơi lưu.');
      return { canceled: true };
    }

    console.log(`[Electron Download] Bắt đầu tải: ${cleanFilename} -> ${filePath}`);

    // Hàm tải hỗ trợ User-Agent và tự động theo redirect
    const fetchStream = async (targetUrl) => {
      const response = await fetch(targetUrl, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': '*/*'
        }
      });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status}: ${response.statusText}`);
      }
      return response;
    };

    let response;
    try {
      response = await fetchStream(url);
    } catch (directErr) {
      console.warn(`[Electron Download] Tải trực tiếp thất bại (${directErr.message}), chuyển sang tải qua server proxy...`);
      const proxyUrl = `https://topify.vn/api/proxy-download?url=${encodeURIComponent(url)}&filename=${encodeURIComponent(cleanFilename)}`;
      response = await fetchStream(proxyUrl);
    }

    const contentLength = response.headers.get('content-length');
    const totalBytes = contentLength ? parseInt(contentLength, 10) : 0;
    let receivedBytes = 0;

    const fileStream = fs.createWriteStream(filePath);

    // Stream trực tiếp dữ liệu vào ổ cứng để không bị tràn RAM
    for await (const chunk of response.body) {
      fileStream.write(chunk);
      receivedBytes += chunk.length;
      if (totalBytes > 0) {
        const percent = Math.min(100, Math.round((receivedBytes / totalBytes) * 100));
        mainWindow?.webContents?.send('download-progress', { url, percent, receivedBytes, totalBytes });
      }
    }

    await new Promise((resolve, reject) => {
      fileStream.end((err) => {
        if (err) reject(err);
        else resolve();
      });
    });

    console.log(`[Electron Download] ✅ Tải thành công: ${filePath} (${receivedBytes} bytes)`);
    return {
      success: true,
      filePath,
      filename: path.basename(filePath),
      size: receivedBytes
    };
  } catch (error) {
    console.error('[Electron Download] ❌ Lỗi tải file:', error);
    return { success: false, error: error.message || 'Lỗi không xác định khi tải file' };
  }
});

// Mở thư mục chứa file vừa tải trên máy
ipcMain.handle('show-item-in-folder', async (event, filePath) => {
  try {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
      return { success: true };
    }
    return { success: false, error: 'Không tìm thấy tệp tin trên máy tính' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

// Mở URL bằng trình duyệt mặc định của hệ thống
ipcMain.handle('open-external', async (event, url) => {
  try {
    if (url && (url.startsWith('http://') || url.startsWith('https://'))) {
      await shell.openExternal(url);
      return { success: true };
    }
    return { success: false, error: 'URL không hợp lệ' };
  } catch (err) {
    return { success: false, error: err.message };
  }
});

