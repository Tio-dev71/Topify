export interface DownloadFileOptions {
  url: string;
  filename: string;
  title?: string;
}

export interface DownloadFileResult {
  success: boolean;
  canceled?: boolean;
  filePath?: string;
  filename?: string;
  error?: string;
}

export interface DownloadProgressEvent {
  url: string;
  percent: number;
  receivedBytes: number;
  totalBytes: number;
}

declare module 'heic2any' {
  const heic2any: (options: any) => Promise<Blob | Blob[]>;
  export default heic2any;
}

declare global {
  interface Window {
    electron?: {
      isDesktopApp?: boolean;
      runFacebookLogin?: (accountData: any) => Promise<any>;
      startAutomationTask?: (taskData: any) => Promise<any>;
      stopAutomationTask?: (data: any) => Promise<any>;
      onFacebookScanProgress?: (callback: (data: { scanId: string; source: string; standard?: boolean; read: number; skipped: number; scrolls: number; eligible: number }) => void) => () => void;
      scanFacebookPosts?: (data: { scanId?: string; fullWindow?: boolean; skip?: string[]; authToken?: string; workspaceId?: string; targetUrl: string; limit?: number; maxAgeHours?: number; accounts?: { id: string; uid?: string | null; status: string; profileId?: string; proxy?: unknown }[] }) => Promise<{ success: boolean; pageName?: string; avatarUrl?: string | null; posts?: any[]; filteredOutOldCount?: number; noRecentPosts?: boolean; message?: string; source?: string; error?: string }>;
      getActiveBrowsers?: () => Promise<Array<{ profileId: string; status: string; url?: string; title?: string; screenshot?: string; timestamp?: number }>>;
      closeActiveBrowser?: (profileId: string) => Promise<{ success: boolean; error?: string }>;
      downloadFile?: (options: DownloadFileOptions) => Promise<DownloadFileResult>;
      showItemInFolder?: (filePath: string) => Promise<{ success: boolean; error?: string }>;
      openExternal?: (url: string) => Promise<{ success: boolean; error?: string }>;
      onDownloadProgress?: (callback: (data: DownloadProgressEvent) => void) => () => void;
      postFacebookGroup?: (options: any) => Promise<{ success: boolean; error?: string; results?: any[] }>;
      onAutoPostStatus?: (callback: (data: any) => void) => () => void;
      onAutomationProgress?: (callback: (data: any) => void) => () => void;
    };
  }
}
