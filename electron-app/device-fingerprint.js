/**
 * Anti-Detect Device Fingerprint Generator & Injector for Topify
 * Generates and deterministically persists realistic, cohesive device profiles
 * (CPU cores, RAM, GPU vendor/renderer, OS, Screen resolution, Client Hints)
 * for each Facebook account/profile to prevent checkpoints and session invalidation.
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

// Realistic Hardware & OS Profiles
const DEVICE_PRESETS = [
  {
    id: 'win11_rtx3060',
    name: 'Windows 11 | Core i7 | RTX 3060 | 16GB RAM',
    os: 'Windows 11',
    platform: 'Win32',
    oscpu: 'Windows NT 10.0; Win64; x64',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'Windows',
      platformVersion: '15.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 12,
    deviceMemory: 16,
    webgl: {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
    }
  },
  {
    id: 'win11_rtx4070',
    name: 'Windows 11 | Core i9 | RTX 4070 | 32GB RAM',
    os: 'Windows 11',
    platform: 'Win32',
    oscpu: 'Windows NT 10.0; Win64; x64',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'Windows',
      platformVersion: '15.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 16,
    deviceMemory: 32,
    webgl: {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4070 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    screen: {
      width: 2560,
      height: 1440,
      availWidth: 2560,
      availHeight: 1400,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
    }
  },
  {
    id: 'win11_iris_xe',
    name: 'Windows 11 Laptop | Core i5 | Intel Iris Xe | 16GB RAM',
    os: 'Windows 11',
    platform: 'Win32',
    oscpu: 'Windows NT 10.0; Win64; x64',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'Windows',
      platformVersion: '15.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 8,
    deviceMemory: 16,
    webgl: {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) Iris(R) Xe Graphics Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1032,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1.25,
    }
  },
  {
    id: 'win10_rx6700xt',
    name: 'Windows 10 | Ryzen 7 | Radeon RX 6700 XT | 16GB RAM',
    os: 'Windows 10',
    platform: 'Win32',
    oscpu: 'Windows NT 10.0; Win64; x64',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'Windows',
      platformVersion: '10.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 8,
    deviceMemory: 16,
    webgl: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, AMD Radeon RX 6700 XT Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
    }
  },
  {
    id: 'win10_gtx1660',
    name: 'Windows 10 | Core i7 | GTX 1660 SUPER | 16GB RAM',
    os: 'Windows 10',
    platform: 'Win32',
    oscpu: 'Windows NT 10.0; Win64; x64',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'Windows',
      platformVersion: '10.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 8,
    deviceMemory: 16,
    webgl: {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce GTX 1660 SUPER Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
    }
  },
  {
    id: 'macos_m2_pro',
    name: 'macOS Sonoma | Apple M2 Pro | 16GB RAM',
    os: 'macOS Sonoma',
    platform: 'MacIntel',
    oscpu: 'Intel Mac OS X 10_15_7',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'macOS',
      platformVersion: '14.5.0',
      architecture: 'arm',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 10,
    deviceMemory: 16,
    webgl: {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M2 Pro, Unspecified Version)',
    },
    screen: {
      width: 1512,
      height: 982,
      availWidth: 1512,
      availHeight: 957,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 2,
    }
  },
  {
    id: 'macos_m1_air',
    name: 'macOS Sonoma | Apple M1 | 8GB RAM',
    os: 'macOS Sonoma',
    platform: 'MacIntel',
    oscpu: 'Intel Mac OS X 10_15_7',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'macOS',
      platformVersion: '14.4.1',
      architecture: 'arm',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 8,
    deviceMemory: 8,
    webgl: {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M1, Unspecified Version)',
    },
    screen: {
      width: 1440,
      height: 900,
      availWidth: 1440,
      availHeight: 875,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 2,
    }
  },
  {
    id: 'macos_intel_pro',
    name: 'macOS Ventura | Core i9 | Radeon Pro 5500M | 32GB RAM',
    os: 'macOS Ventura',
    platform: 'MacIntel',
    oscpu: 'Intel Mac OS X 10_15_7',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'macOS',
      platformVersion: '13.6.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 8,
    deviceMemory: 32,
    webgl: {
      vendor: 'Google Inc. (AMD)',
      renderer: 'ANGLE (AMD, AMD Radeon Pro 5500M Metal Renderer, Unspecified Version)',
    },
    screen: {
      width: 1792,
      height: 1120,
      availWidth: 1792,
      availHeight: 1095,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 2,
    }
  },
  {
    id: 'win11_uhd770',
    name: 'Windows 11 | Core i5-13400 | Intel UHD 770 | 16GB RAM',
    os: 'Windows 11',
    platform: 'Win32',
    oscpu: 'Windows NT 10.0; Win64; x64',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'Windows',
      platformVersion: '15.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 10,
    deviceMemory: 16,
    webgl: {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 770 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
    }
  },
  {
    id: 'win10_uhd630',
    name: 'Windows 10 | Core i5-10400 | Intel UHD 630 | 8GB RAM',
    os: 'Windows 10',
    platform: 'Win32',
    oscpu: 'Windows NT 10.0; Win64; x64',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/129.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'Windows',
      platformVersion: '10.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 6,
    deviceMemory: 8,
    webgl: {
      vendor: 'Google Inc. (Intel)',
      renderer: 'ANGLE (Intel, Intel(R) UHD Graphics 630 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    screen: {
      width: 1920,
      height: 1080,
      availWidth: 1920,
      availHeight: 1040,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
    }
  },
  {
    id: 'macos_m3_max',
    name: 'macOS Sonoma | Apple M3 Max | 36GB RAM',
    os: 'macOS Sonoma',
    platform: 'MacIntel',
    oscpu: 'Intel Mac OS X 10_15_7',
    userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'macOS',
      platformVersion: '14.6.1',
      architecture: 'arm',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 14,
    deviceMemory: 32,
    webgl: {
      vendor: 'Google Inc. (Apple)',
      renderer: 'ANGLE (Apple, ANGLE Metal Renderer: Apple M3 Max, Unspecified Version)',
    },
    screen: {
      width: 1728,
      height: 1117,
      availWidth: 1728,
      availHeight: 1092,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 2,
    }
  },
  {
    id: 'win11_rtx4080',
    name: 'Windows 11 | Ryzen 9 | RTX 4080 | 32GB RAM',
    os: 'Windows 11',
    platform: 'Win32',
    oscpu: 'Windows NT 10.0; Win64; x64',
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36',
    clientHints: {
      platform: 'Windows',
      platformVersion: '15.0.0',
      architecture: 'x86',
      bitness: '64',
      model: '',
    },
    hardwareConcurrency: 16,
    deviceMemory: 32,
    webgl: {
      vendor: 'Google Inc. (NVIDIA)',
      renderer: 'ANGLE (NVIDIA, NVIDIA GeForce RTX 4080 Direct3D11 vs_5_0 ps_5_0, D3D11)',
    },
    screen: {
      width: 2560,
      height: 1440,
      availWidth: 2560,
      availHeight: 1400,
      colorDepth: 24,
      pixelDepth: 24,
      devicePixelRatio: 1,
    }
  }
];

/**
 * Deterministically hash a string into a positive integer
 */
function hashString(str) {
  let hash = 0;
  if (!str || str.length === 0) return 0;
  for (let i = 0; i < str.length; i++) {
    const char = str.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0; // Convert to 32bit integer
  }
  return Math.abs(hash);
}

function getHostPresetPool() {
  if (process.platform === 'win32') {
    const winPresets = DEVICE_PRESETS.filter((p) => p.platform === 'Win32');
    if (winPresets.length > 0) return winPresets;
  }
  if (process.platform === 'darwin') {
    const macPresets = DEVICE_PRESETS.filter((p) => p.platform === 'MacIntel');
    if (macPresets.length > 0) return macPresets;
  }
  return DEVICE_PRESETS;
}

function expectedHostPlatform() {
  if (process.platform === 'win32') return 'Win32';
  if (process.platform === 'darwin') return 'MacIntel';
  return null;
}

/**
 * Get or create a persistent device profile for an account/safeProfileId.
 * Always aligns OS platform with host Chrome binary and avoids forcing outdated Chrome UA strings.
 */
function getOrCreateDeviceProfile(safeProfileId, profileDir) {
  const targetDir = profileDir || path.join(os.homedir(), '.autopost', 'profiles', safeProfileId);
  const fpFile = path.join(targetDir, 'device_fingerprint.json');

  if (!fs.existsSync(targetDir)) {
    try {
      fs.mkdirSync(targetDir, { recursive: true });
    } catch (e) { }
  }

  const hostPlatform = expectedHostPlatform();
  const hostPool = getHostPresetPool();

  // 1. Try reading existing saved fingerprint (re-align if OS platform mismatches host)
  if (fs.existsSync(fpFile)) {
    try {
      const data = JSON.parse(fs.readFileSync(fpFile, 'utf8'));
      const platformMatches = !hostPlatform || data?.platform === hostPlatform;
      if (data && data.hardwareConcurrency && platformMatches) {
        return {
          ...data,
          // Never force an outdated hardcoded Chrome/130 userAgent over native Chrome Sec-CH-UA
          userAgent: undefined,
        };
      }
    } catch (e) {
      console.warn(`[Fingerprint] Lỗi đọc ${fpFile}, tạo mới cấu hình...`, e.message);
    }
  }

  // 2. Select preset matching host OS deterministically by safeProfileId hash
  const hash = hashString(safeProfileId);
  const presetIndex = hash % hostPool.length;
  const chosenPreset = { ...hostPool[presetIndex] };

  chosenPreset.locale = 'vi-VN';
  chosenPreset.timezoneId = 'Asia/Ho_Chi_Minh';
  chosenPreset.languages = ['vi-VN', 'vi', 'en-US', 'en'];
  chosenPreset.createdTime = new Date().toISOString();
  chosenPreset.profileId = safeProfileId;
  // Do not persist stale Chrome version override that conflicts with native Sec-CH-UA headers
  delete chosenPreset.userAgent;

  // 3. Persist to disk
  try {
    fs.writeFileSync(fpFile, JSON.stringify(chosenPreset, null, 2), 'utf8');
    console.log(`[Fingerprint] Đã khởi tạo & lưu cấu hình thiết bị cho profile [${safeProfileId}]: ${chosenPreset.name}`);
  } catch (e) {
    console.error(`[Fingerprint] Không thể lưu file cấu hình ${fpFile}:`, e.message);
  }

  return chosenPreset;
}

/**
 * Minimal, non-intrusive anti-detect script: ensures navigator.webdriver is hidden
 * while preserving native Chrome Client Hints, Sec-CH-UA, WebGL, AudioContext, and window.chrome
 * so HTTP headers and JS APIs never mismatch or expose non-native prototype tampering.
 */
async function injectDeviceFingerprint(browserContext, _deviceProfile) {
  if (!browserContext) return;

  await browserContext.addInitScript(() => {
    try {
      if (navigator.webdriver) {
        try {
          delete Object.getPrototypeOf(navigator).webdriver;
        } catch (e) { }
        try {
          Object.defineProperty(navigator, 'webdriver', {
            get: () => undefined,
            configurable: true,
          });
        } catch (e) { }
      }
    } catch (injectError) {
      console.error('[DeviceFingerprint] Injection error:', injectError);
    }
  });
}

module.exports = {
  DEVICE_PRESETS,
  getOrCreateDeviceProfile,
  injectDeviceFingerprint
};
