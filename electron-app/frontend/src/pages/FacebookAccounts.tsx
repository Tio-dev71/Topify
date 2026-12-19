import { useState, useEffect } from 'react';
import { Plus, Trash2, Shield, AlertCircle, CheckCircle2, Play, Users, Key, X, Globe, Square, ExternalLink, Eye, Edit2, Copy, Check } from 'lucide-react';
import { toast } from 'sonner';
import * as OTPAuth from 'otpauth';
import api, { getElectronAuthContext } from '../lib/axios';

interface FbAccount {
  id: string;
  name: string;
  uid: string | null;
  status: 'LIVE' | 'SESSION_EXPIRED' | 'CHECKPOINT' | 'DEAD';
  profileId: string;
  proxy?: string | null;
  twoFactorCode?: string | null;
  createdAt: string;
}

interface ProxyItem {
  id: string;
  protocol: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
  status: string;
}

export default function FacebookAccounts() {
  const [accounts, setAccounts] = useState<FbAccount[]>([]);
  const [loading, setLoading] = useState(true);
  const [showAddModal, setShowAddModal] = useState(false);
  const [rawInput, setRawInput] = useState('');
  const [adding, setAdding] = useState(false);
  const [processingId, setProcessingId] = useState<string | null>(null);
  
  // View & Edit Modal states
  const [viewingAccount, setViewingAccount] = useState<FbAccount | null>(null);
  const [editingAccount, setEditingAccount] = useState<FbAccount | null>(null);
  const [editAccountForm, setEditAccountForm] = useState({
    name: '',
    twoFactorCode: '',
    proxy: '',
    status: 'LIVE' as 'LIVE' | 'SESSION_EXPIRED' | 'CHECKPOINT' | 'DEAD'
  });
  const [isUpdatingAccount, setIsUpdatingAccount] = useState(false);
  const [copiedField, setCopiedField] = useState<string | null>(null);

  // Multi-select state
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [isRunningMultiple, setIsRunningMultiple] = useState(false);

  // Proxy assignment state
  const [showProxyModal, setShowProxyModal] = useState(false);
  const [proxyInput, setProxyInput] = useState('');
  const [proxyPool, setProxyPool] = useState<ProxyItem[]>([]);
  const [assigningProxy, setAssigningProxy] = useState(false);
  
  // Active browsers state
  const [activeBrowserIds, setActiveBrowserIds] = useState<string[]>([]);

  useEffect(() => {
    fetchAccounts();
    
    // Poll for active browsers
    const interval = setInterval(async () => {
      if (typeof window !== 'undefined' && window.electron && window.electron.getActiveBrowsers) {
        const activeData = await window.electron.getActiveBrowsers();
        if (Array.isArray(activeData)) {
          const ids = activeData.map((b: any) => (typeof b === 'string' ? b : b.profileId)).filter(Boolean);
          setActiveBrowserIds(ids);
        }
      }
    }, 2000);
    
    return () => clearInterval(interval);
  }, []);

  const fetchAccounts = async () => {
    try {
      const res = await api.get('/facebook-accounts');
      if (Array.isArray(res.data)) setAccounts(res.data);
    } catch (e) {
      console.error(e);
      toast.error('Không thể tải danh sách tài khoản');
    } finally {
      setLoading(false);
    }
  };

  const handleAddAccounts = async () => {
    if (!rawInput.trim()) return;
    setAdding(true);
    try {
      await api.post('/facebook-accounts', { rawAccounts: rawInput });
      setRawInput('');
      setShowAddModal(false);
      toast.success('Thêm tài khoản thành công');
      fetchAccounts();
    } catch (e: any) {
      console.error(e);
      toast.error(`Lỗi: ${e.response?.data?.error || 'Không thể thêm tài khoản'}`);
    } finally {
      setAdding(false);
    }
  };

  const handleDelete = async (id: string) => {
    if (!window.confirm('Bạn có chắc chắn muốn xoá tài khoản này không?')) return;
    try {
      await api.delete(`/facebook-accounts?id=${id}`);
      setSelectedIds(prev => prev.filter(selectedId => selectedId !== id));
      if (viewingAccount?.id === id) setViewingAccount(null);
      if (editingAccount?.id === id) setEditingAccount(null);
      fetchAccounts();
      toast.success('Đã xoá tài khoản');
    } catch (e) {
      console.error(e);
      toast.error('Lỗi khi xoá tài khoản');
    }
  };

  const handleOpenEdit = (acc: FbAccount) => {
    setEditingAccount(acc);
    setEditAccountForm({
      name: acc.name || '',
      twoFactorCode: acc.twoFactorCode || '',
      proxy: acc.proxy || '',
      status: acc.status || 'LIVE',
    });
    setViewingAccount(null);
  };

  const handleSaveEdit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingAccount) return;
    setIsUpdatingAccount(true);
    try {
      await api.patch('/facebook-accounts', {
        id: editingAccount.id,
        name: editAccountForm.name.trim(),
        twoFactorCode: editAccountForm.twoFactorCode.trim() || null,
        proxy: editAccountForm.proxy.trim() || '',
        ...(editAccountForm.status !== editingAccount.status && { status: editAccountForm.status }),
      });
      toast.success('Đã cập nhật thông tin tài khoản');
      setEditingAccount(null);
      fetchAccounts();
    } catch (e: any) {
      toast.error(`Lỗi: ${e.response?.data?.error || 'Không thể cập nhật tài khoản'}`);
    } finally {
      setIsUpdatingAccount(false);
    }
  };

  const openSession = async (id: string, verifyOnly = false, batch = false) => {
    const account = accounts.find(a => a.id === id);
    const run = window.electron?.runFacebookLogin;
    if (!account || !run) return toast.error('Hãy mở tài khoản trong Topify Desktop.');
    setProcessingId(id);
    try {
      const { profileId, uid, proxy } = account;
      const result = await run({ id, profileId, uid, proxy, verifyOnly, batch, ...getElectronAuthContext() });
      if (result.sessionVerified) toast.success(result.windowOpen
        ? 'Đã xác nhận đúng phiên Facebook. Hãy đóng cửa sổ Facebook để lịch có thể chạy.'
        : 'Đã xác nhận phiên đã lưu. Tài khoản đang LIVE.');
      else if (!result.success) toast.warning(result.error || 'Chưa xác minh được tài khoản.');
      else if (!batch) toast.info('Đã mở hồ sơ Facebook. Bấm Kiểm tra phiên để xác nhận trạng thái.');
    } catch {
      toast.error('Không thể kiểm tra trình duyệt.');
    } finally {
      if (!batch) await fetchAccounts();
      setProcessingId(null);
    }
  };

  const handleCloseBrowser = async (profileId: string) => {
    try {
      // @ts-ignore
      if (typeof window !== 'undefined' && window.electron && window.electron.closeActiveBrowser) {
        // @ts-ignore
        const res = await window.electron.closeActiveBrowser(profileId);
        setActiveBrowserIds(prev => prev.filter(p => p !== profileId));
        if (res.success) {
          toast.success('Đã đóng trình duyệt');
        }
      }
    } catch (e) {
      console.error(e);
    }
  };

  const handleRunSelected = async () => {
    if (selectedIds.length === 0) return;
    setIsRunningMultiple(true);

    for (const id of selectedIds) {
      if (!accounts.some(a => a.id === id && a.status === 'LIVE')) continue;
      await openSession(id, false, true);
      await new Promise(r => setTimeout(r, 2000)); 
    }

    await fetchAccounts();
    setIsRunningMultiple(false);
    toast.success('Đã chạy xong danh sách tài khoản được chọn!');
  };

  const handleDeleteSelected = async () => {
    if (selectedIds.length === 0) return;
    if (!window.confirm(`Bạn có chắc chắn muốn xoá ${selectedIds.length} tài khoản đã chọn?`)) return;
    
    setIsRunningMultiple(true);
    try {
      for (const id of selectedIds) {
        await api.delete(`/facebook-accounts?id=${id}`);
      }
      setSelectedIds([]);
      fetchAccounts();
      toast.success(`Đã xoá ${selectedIds.length} tài khoản`);
    } catch (e) {
      console.error(e);
      toast.error('Có lỗi xảy ra khi xoá một số tài khoản');
    } finally {
      setIsRunningMultiple(false);
    }
  };

  const handleCheckLiveSelected = async () => {
    setIsRunningMultiple(true);
    try {
      const { data } = await api.get<FbAccount[]>('/facebook-accounts');
      setAccounts(data);
      const live = data.filter(a => selectedIds.includes(a.id) && a.status === 'LIVE').length;
      toast.info(`${live}/${selectedIds.length} tài khoản đang LIVE trên máy chủ. Chưa kiểm tra từng phiên trình duyệt.`);
    } catch {
      toast.error('Không tải được trạng thái tài khoản.');
    } finally {
      setIsRunningMultiple(false);
    }
  };

  const openProxyModal = async () => {
    if (selectedIds.length === 0) return;
    // Fetch proxy pool
    try {
      const res = await api.get('/proxies');
      const list = Array.isArray(res.data) ? res.data : (res.data?.proxies || []);
      setProxyPool(list.filter((p: ProxyItem) => p.status === 'ACTIVE'));
    } catch (e) {
      console.error(e);
    }
    setShowProxyModal(true);
  };

  const handleAssignProxy = async (proxyStr: string) => {
    if (selectedIds.length === 0) return;
    setAssigningProxy(true);
    try {
      await api.patch('/facebook-accounts', {
        ids: selectedIds,
        proxy: proxyStr
      });
      fetchAccounts();
      setShowProxyModal(false);
      setProxyInput('');
      toast.success(`Đã gán proxy cho ${selectedIds.length} tài khoản`);
    } catch (e) {
      console.error(e);
      toast.error('Lỗi khi gán proxy');
    } finally {
      setAssigningProxy(false);
    }
  };

  const handleRemoveProxy = async () => {
    if (selectedIds.length === 0) return;
    if (!window.confirm('Gỡ proxy khỏi các tài khoản đã chọn?')) return;
    setAssigningProxy(true);
    try {
      await api.patch('/facebook-accounts', {
        ids: selectedIds,
        proxy: ''
      });
      fetchAccounts();
      toast.success(`Đã gỡ proxy khỏi ${selectedIds.length} tài khoản`);
    } catch (e) {
      console.error(e);
      toast.error('Lỗi khi gỡ proxy');
    } finally {
      setAssigningProxy(false);
    }
  };

  const handleRemoveSingleProxy = async (id: string) => {
    try {
      await api.patch('/facebook-accounts', {
        ids: [id],
        proxy: ''
      });
      fetchAccounts();
      toast.success('Đã gỡ proxy khỏi tài khoản');
    } catch (e) {
      console.error(e);
      toast.error('Lỗi khi gỡ proxy');
    }
  };

  const toggleSelectAll = () => {
    if (selectedIds.length === accounts.length && accounts.length > 0) {
      setSelectedIds([]);
    } else {
      setSelectedIds(accounts.map(acc => acc.id));
    }
  };

  const toggleSelectAccount = (id: string) => {
    if (selectedIds.includes(id)) {
      setSelectedIds(prev => prev.filter(selectedId => selectedId !== id));
    } else {
      setSelectedIds(prev => [...prev, id]);
    }
  };

  const handleGet2FA = async (account: FbAccount) => {
    if (!account.twoFactorCode) {
      toast.error('Không tìm thấy mã 2FA secret cho tài khoản này.');
      return;
    }
    
    try {
      const cleanSecret = account.twoFactorCode
        .toUpperCase()
        .replace(/[^A-Z2-7]/g, (char) => {
          if (char === '0') return 'O';
          if (char === '1') return 'I';
          if (char === '8') return 'B';
          if (char === '9') return 'Q';
          return '';
        });

      const totp = new OTPAuth.TOTP({
        algorithm: 'SHA1',
        digits: 6,
        period: 30,
        secret: OTPAuth.Secret.fromBase32(cleanSecret)
      });
      const otp = totp.generate();
      navigator.clipboard.writeText(otp);
      toast.success(`Đã copy mã 2FA: ${otp}`);
    } catch (error) {
      console.error(error);
      toast.error('Lỗi khi tạo mã 2FA, kiểm tra lại secret key.');
    }
  };

  return (
    <div className="space-y-6 animate-fade-in">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h1 className="text-[28px] font-semibold tracking-tight flex items-center gap-2">
            <Users className="w-6 h-6 text-[var(--color-primary)]" />
            Tài khoản Facebook
          </h1>
          <p className="text-gray-500 mt-1">
            Quản lý các profile Facebook dùng để tự động hoá
          </p>
        </div>
        <div className="flex items-center gap-3 flex-wrap">
          <button
            onClick={handleDeleteSelected}
            disabled={selectedIds.length === 0 || isRunningMultiple}
            className="bg-red-50 text-red-600 hover:bg-red-100 disabled:opacity-50 whitespace-nowrap inline-flex items-center justify-center gap-2 shrink-0 px-4 py-2 rounded-xl text-[14px] font-medium transition-colors"
          >
            <Trash2 className="w-4 h-4 shrink-0" />
            <span>Xóa đã chọn</span>
          </button>

          <button
            onClick={handleCheckLiveSelected}
            disabled={selectedIds.length === 0 || isRunningMultiple}
            className="bg-blue-50 text-blue-600 hover:bg-blue-100 disabled:opacity-50 whitespace-nowrap inline-flex items-center justify-center gap-2 shrink-0 px-4 py-2 rounded-xl text-[14px] font-medium transition-colors"
          >
            {isRunningMultiple ? (
              <div className="w-4 h-4 border-2 border-blue-600 border-t-transparent rounded-full animate-spin shrink-0"></div>
            ) : (
              <Shield className="w-4 h-4 shrink-0" />
            )}
            <span>Xem trạng thái đã chọn</span>
          </button>

          <button
            onClick={handleRunSelected}
            disabled={selectedIds.length === 0 || isRunningMultiple}
            className="bg-emerald-50 text-emerald-600 hover:bg-emerald-100 disabled:opacity-50 whitespace-nowrap inline-flex items-center justify-center gap-2 shrink-0 px-4 py-2 rounded-xl text-[14px] font-medium transition-colors"
          >
            {isRunningMultiple ? (
              <div className="w-4 h-4 border-2 border-emerald-600 border-t-transparent rounded-full animate-spin shrink-0"></div>
            ) : (
              <Play className="w-4 h-4 fill-current shrink-0" />
            )}
            <span>Chạy đã chọn</span>
          </button>

          <button
            onClick={openProxyModal}
            disabled={selectedIds.length === 0 || isRunningMultiple}
            className="bg-purple-50 text-purple-600 hover:bg-purple-100 disabled:opacity-50 whitespace-nowrap inline-flex items-center justify-center gap-2 shrink-0 px-4 py-2 rounded-xl text-[14px] font-medium transition-colors"
          >
            <Globe className="w-4 h-4 shrink-0" />
            <span>Gán Proxy</span>
          </button>
          
          <button
            onClick={() => setShowAddModal(true)}
            className="bg-[var(--color-primary)] hover:opacity-90 text-white whitespace-nowrap inline-flex items-center justify-center gap-2 shrink-0 px-4 py-2 rounded-xl text-[14px] font-medium transition-colors"
          >
            <Plus className="w-4 h-4 shrink-0" />
            <span>Thêm tài khoản</span>
          </button>
        </div>
      </div>

      {loading ? (
        <div className="flex items-center justify-center h-64">
          <div className="w-8 h-8 border-4 border-[var(--color-primary)] border-t-transparent rounded-full animate-spin"></div>
        </div>
      ) : (
        <div className="bg-white rounded-2xl shadow-sm border border-gray-100 overflow-hidden">
          <table className="w-full text-left text-[14px]">
            <thead className="bg-gray-50 border-b border-gray-100">
              <tr>
                <th className="px-6 py-4 w-12">
                  <input 
                    type="checkbox"
                    className="w-4 h-4 rounded border-gray-300 text-[var(--color-primary)] focus:ring-[var(--color-primary)] cursor-pointer"
                    checked={selectedIds.length === accounts.length && accounts.length > 0}
                    onChange={toggleSelectAll}
                  />
                </th>
                <th className="px-6 py-4 font-medium text-gray-500">Tên</th>
                <th className="px-6 py-4 font-medium text-gray-500">UID</th>
                <th className="px-6 py-4 font-medium text-gray-500">Trạng thái</th>
                <th className="px-6 py-4 font-medium text-gray-500">Proxy</th>
                <th className="px-6 py-4 font-medium text-gray-500 text-right">Thao tác</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-gray-100">
              {accounts.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-6 py-12 text-center text-gray-500">
                    Chưa có tài khoản nào. Vui lòng thêm tài khoản để bắt đầu.
                  </td>
                </tr>
              ) : (
                accounts.map((acc) => (
                  <tr key={acc.id} className="hover:bg-gray-50 transition-colors">
                    <td className="px-6 py-4">
                      <input 
                        type="checkbox"
                        className="w-4 h-4 rounded border-gray-300 text-blue-600 focus:ring-blue-500 cursor-pointer"
                        checked={selectedIds.includes(acc.id)}
                        onChange={() => toggleSelectAccount(acc.id)}
                      />
                    </td>
                    <td className="px-6 py-4 font-medium text-gray-900">{acc.name}</td>
                    <td className="px-6 py-4 text-gray-600 font-mono">{acc.uid || 'N/A'}</td>
                    <td className="px-6 py-4">
                      {acc.status === 'LIVE' && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-emerald-100 text-emerald-700">
                          <CheckCircle2 className="w-3.5 h-3.5" /> LIVE
                        </span>
                      )}
                      {acc.status === 'SESSION_EXPIRED' && (
                        <span className="text-amber-700 text-xs font-semibold">Cần đăng nhập</span>
                      )}
                      {acc.status === 'CHECKPOINT' && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-amber-100 text-amber-700">
                          <AlertCircle className="w-3.5 h-3.5" /> CHECKPOINT
                        </span>
                      )}
                      {acc.status === 'DEAD' && (
                        <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-red-100 text-red-700">
                          <Shield className="w-3.5 h-3.5" /> DEAD
                        </span>
                      )}
                    </td>
                    <td className="px-6 py-4">
                      {acc.proxy ? (
                        <div className="inline-flex items-center gap-1.5">
                          <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full text-xs font-medium bg-purple-100 text-purple-700 max-w-[170px] truncate">
                            <Globe className="w-3 h-3 flex-shrink-0" />
                            {acc.proxy.replace(/^https?:\/\//, '').replace(/:.+@/, ':***@')}
                          </span>
                          <button
                            onClick={() => handleRemoveSingleProxy(acc.id)}
                            className="p-1 text-gray-400 hover:text-red-600 hover:bg-red-50 rounded-full transition-colors"
                            title="Gỡ proxy"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <span className="text-xs text-gray-400">Trực tiếp</span>
                      )}
                    </td>
                    <td className="px-6 py-4 text-right">
                      <div className="flex items-center justify-end gap-2">
                        {processingId === acc.id ? (
                          <div className="w-4 h-4 border-2 border-blue-500 border-t-transparent rounded-full animate-spin mr-2"></div>
                        ) : (
                          <>
                            <button
                              onClick={() => openSession(acc.id, true)}
                              className="p-2 text-xs whitespace-nowrap text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors"
                              title="Kiểm tra phiên"
                            >
                              <Shield className="w-4 h-4 inline" /> Kiểm tra phiên
                            </button>
                            {acc.twoFactorCode && (
                              <button
                                onClick={() => handleGet2FA(acc)}
                                className="p-2 text-indigo-600 hover:bg-indigo-50 rounded-lg transition-colors"
                                title="Lấy mã 2FA"
                              >
                                <Key className="w-4 h-4" />
                              </button>
                            )}
                            {activeBrowserIds.includes(acc.profileId) ? (
                              <div className="flex items-center gap-1">
                                <button
                                  onClick={() => openSession(acc.id)}
                                  className="p-1.5 text-emerald-600 hover:bg-emerald-50 rounded-lg transition-colors flex items-center gap-1 text-xs font-semibold"
                                  title="Đang mở - Bấm để hiện cửa sổ Facebook"
                                >
                                  <ExternalLink className="w-4 h-4" />
                                  <span className="hidden sm:inline">Mở</span>
                                </button>
                                <button
                                  onClick={() => handleCloseBrowser(acc.profileId)}
                                  className="p-1.5 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                                  title="Đóng trình duyệt này"
                                >
                                  <Square className="w-3.5 h-3.5 fill-red-600" />
                                </button>
                              </div>
                            ) : (
                              <button
                                onClick={() => openSession(acc.id)}
                                className="p-2 text-blue-600 hover:bg-blue-50 rounded-lg transition-colors"
                                title="Mở trình duyệt"
                              >
                                <Play className="w-4 h-4" />
                              </button>
                            )}
                            <button
                              onClick={() => setViewingAccount(acc)}
                              className="p-2 text-gray-500 hover:text-indigo-600 hover:bg-gray-100 rounded-lg transition-colors"
                              title="Xem chi tiết"
                            >
                              <Eye className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleOpenEdit(acc)}
                              className="p-2 text-gray-500 hover:text-indigo-600 hover:bg-gray-100 rounded-lg transition-colors"
                              title="Chỉnh sửa"
                            >
                              <Edit2 className="w-4 h-4" />
                            </button>
                            <button
                              onClick={() => handleDelete(acc.id)}
                              className="p-2 text-red-600 hover:bg-red-50 rounded-lg transition-colors"
                              title="Xóa"
                            >
                              <Trash2 className="w-4 h-4" />
                            </button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      )}

      {/* Add Modal */}
      {showAddModal && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-2xl w-full max-w-lg shadow-xl overflow-hidden scale-100">
            <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center">
              <h3 className="text-[16px] font-semibold">Nhập tài khoản</h3>
              <button onClick={() => setShowAddModal(false)} className="text-gray-400 hover:text-gray-900 transition-colors">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6">
              <p className="text-[14px] text-gray-500 mb-3">
                Dán danh sách tài khoản, mỗi tài khoản một dòng.<br />
                Định dạng: <code className="bg-gray-100 px-1.5 py-0.5 rounded text-[var(--color-primary)] font-mono text-[12px]">UID|Pass|2FA|Email</code>
              </p>
              <textarea
                value={rawInput}
                onChange={(e) => setRawInput(e.target.value)}
                placeholder="100012345678|Password123|JBSWY3DPEHPK3PXP"
                className="w-full h-48 resize-none font-mono text-[13px] p-3 border border-gray-200 rounded-xl focus:outline-none focus:ring-2 focus:ring-[var(--color-primary)]"
              />
            </div>
            <div className="px-6 py-4 bg-gray-50 border-t border-gray-100 flex justify-end gap-3">
              <button
                onClick={() => setShowAddModal(false)}
                className="px-4 py-2 text-gray-700 bg-white border border-gray-200 hover:bg-gray-50 rounded-xl text-[14px] font-medium transition-colors"
              >
                Hủy
              </button>
              <button
                onClick={handleAddAccounts}
                disabled={adding || !rawInput.trim()}
                className="px-4 py-2 text-white bg-[var(--color-primary)] hover:opacity-90 disabled:opacity-50 rounded-xl text-[14px] font-medium transition-colors"
              >
                {adding ? 'Đang nhập...' : 'Nhập'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Proxy Assignment Modal */}
      {showProxyModal && (
        <div className="fixed inset-0 bg-black/50 backdrop-blur-sm z-50 flex items-center justify-center p-4 animate-fade-in">
          <div className="bg-white rounded-2xl w-full max-w-md shadow-xl overflow-hidden">
            <div className="px-6 py-4 border-b border-gray-100 flex justify-between items-center">
              <h3 className="text-[16px] font-semibold flex items-center gap-2">
                <Globe className="w-5 h-5 text-purple-600" />
                Gán Proxy cho {selectedIds.length} tài khoản
              </h3>
              <button onClick={() => setShowProxyModal(false)} className="text-gray-400 hover:text-gray-900 transition-colors">
                <X className="w-5 h-5" />
              </button>
            </div>
            <div className="p-6 space-y-4">
              {/* Manual input */}
              <div>
                <label className="block text-[13px] font-medium text-gray-700 mb-1.5">Nhập proxy thủ công</label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={proxyInput}
                    onChange={(e) => setProxyInput(e.target.value)}
                    placeholder="http://127.0.0.1:56789"
                    className="flex-1 px-3 py-2 border border-gray-200 rounded-xl text-[13px] font-mono focus:outline-none focus:ring-2 focus:ring-purple-500"
                  />
                  <button
                    onClick={() => handleAssignProxy(proxyInput)}
                    disabled={!proxyInput.trim() || assigningProxy}
                    className="px-4 py-2 bg-purple-600 text-white rounded-xl text-[13px] font-medium hover:bg-purple-700 disabled:opacity-50 transition-colors whitespace-nowrap"
                  >
                    {assigningProxy ? 'Đang gán...' : 'Gán'}
                  </button>
                </div>
              </div>

              {/* Proxy pool */}
              {proxyPool.length > 0 && (
                <div>
                  <label className="block text-[13px] font-medium text-gray-700 mb-1.5">Hoặc chọn từ Proxy Pool</label>
                  <div className="space-y-2 max-h-48 overflow-y-auto">
                    {proxyPool.map((p) => {
                      const proxyStr = p.username && p.password
                        ? `${p.protocol}://${p.username}:${p.password}@${p.host}:${p.port}`
                        : `${p.protocol}://${p.host}:${p.port}`;
                      return (
                        <button
                          key={p.id}
                          onClick={() => handleAssignProxy(proxyStr)}
                          disabled={assigningProxy}
                          className="w-full flex items-center justify-between px-3 py-2.5 bg-gray-50 hover:bg-purple-50 border border-gray-200 hover:border-purple-300 rounded-xl transition-colors text-left disabled:opacity-50"
                        >
                          <span className="font-mono text-[12px] text-gray-700 truncate">{proxyStr}</span>
                          <span className="text-[11px] text-purple-600 font-medium ml-2 whitespace-nowrap">Chọn</span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Remove proxy */}
              <div className="pt-2 border-t border-gray-100">
                <button
                  onClick={handleRemoveProxy}
                  disabled={assigningProxy}
                  className="w-full px-4 py-2 text-red-600 bg-red-50 hover:bg-red-100 rounded-xl text-[13px] font-medium transition-colors disabled:opacity-50"
                >
                  Gỡ proxy khỏi tài khoản đã chọn
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* View Account Modal */}
      {viewingAccount && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-in fade-in duration-150" onClick={() => setViewingAccount(null)}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg overflow-hidden border border-gray-100 p-6 space-y-5 animate-in zoom-in-95 duration-150" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-start pb-3 border-b border-gray-100">
              <div>
                <span className="text-xs font-semibold px-2.5 py-0.5 rounded-full bg-blue-50 text-blue-700 inline-block mb-1">
                  Chi tiết tài khoản Facebook
                </span>
                <h3 className="text-lg font-bold text-gray-900">{viewingAccount.name}</h3>
              </div>
              <button 
                onClick={() => setViewingAccount(null)}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="space-y-3 text-[13px]">
              <div className="p-3 bg-gray-50 rounded-xl border border-gray-100 flex items-center justify-between">
                <div>
                  <span className="text-xs text-gray-400 block">UID Facebook:</span>
                  <span className="font-mono font-medium text-gray-800">{viewingAccount.uid || 'Chưa xác định'}</span>
                </div>
                {viewingAccount.uid && (
                  <button
                    onClick={() => {
                      navigator.clipboard.writeText(viewingAccount.uid || '');
                      setCopiedField('uid');
                      setTimeout(() => setCopiedField(null), 1500);
                    }}
                    className="p-1.5 text-gray-400 hover:text-indigo-600 rounded"
                    title="Sao chép UID"
                  >
                    {copiedField === 'uid' ? <Check className="w-4 h-4 text-green-500" /> : <Copy className="w-4 h-4" />}
                  </button>
                )}
              </div>

              <div className="p-3 bg-gray-50 rounded-xl border border-gray-100 flex items-center justify-between">
                <div>
                  <span className="text-xs text-gray-400 block">Trạng thái:</span>
                  <span className={`inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-full text-xs font-medium mt-0.5 ${
                    viewingAccount.status === 'LIVE' ? 'bg-emerald-50 text-emerald-700' :
                    viewingAccount.status === 'CHECKPOINT' ? 'bg-amber-50 text-amber-700' :
                    'bg-red-50 text-red-700'
                  }`}>
                    {viewingAccount.status === 'LIVE' ? 'Hoạt động (LIVE)' :
                     viewingAccount.status === 'SESSION_EXPIRED' ? 'Cần đăng nhập' : viewingAccount.status === 'CHECKPOINT' ? 'Checkpoint' : 'Đã chết (DEAD)'}
                  </span>
                </div>
                <div>
                  <span className="text-xs text-gray-400 block">Profile ID:</span>
                  <span className="font-mono text-xs text-gray-600 truncate max-w-[140px] block" title={viewingAccount.profileId}>
                    {viewingAccount.profileId}
                  </span>
                </div>
              </div>

              <div className="p-3 bg-gray-50 rounded-xl border border-gray-100">
                <span className="text-xs text-gray-400 block mb-1">Proxy mạng:</span>
                <span className="font-mono text-xs text-gray-800 break-all select-all block">
                  {viewingAccount.proxy || 'Không có (Kết nối trực tiếp mạng máy chủ)'}
                </span>
              </div>

              {viewingAccount.twoFactorCode && (
                <div className="p-3 bg-indigo-50/50 rounded-xl border border-indigo-100 flex items-center justify-between">
                  <div>
                    <span className="text-xs text-indigo-500 font-medium block">Khóa bảo mật 2FA:</span>
                    <span className="font-mono text-xs text-indigo-900 truncate max-w-[240px] block" title={viewingAccount.twoFactorCode}>
                      {viewingAccount.twoFactorCode}
                    </span>
                  </div>
                  <button
                    onClick={() => handleGet2FA(viewingAccount)}
                    className="px-3 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-medium flex items-center gap-1 transition-colors shadow-sm"
                  >
                    <Key className="w-3.5 h-3.5" />
                    Lấy OTP
                  </button>
                </div>
              )}

              {viewingAccount.createdAt && (
                <div className="text-xs text-gray-400 flex justify-between pt-1">
                  <span>Ngày thêm vào hệ thống:</span>
                  <span className="font-medium text-gray-600">
                    {new Date(viewingAccount.createdAt).toLocaleString('vi-VN')}
                  </span>
                </div>
              )}
            </div>

            <div className="flex justify-between items-center pt-4 border-t border-gray-100">
              <button
                type="button"
                onClick={() => {
                  const id = viewingAccount.id;
                  handleDelete(id);
                }}
                className="px-3 py-2 text-xs font-medium text-red-600 hover:bg-red-50 rounded-xl transition-colors flex items-center gap-1.5"
              >
                <Trash2 className="w-3.5 h-3.5" />
                Xóa tài khoản
              </button>
              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setViewingAccount(null)}
                  className="px-4 py-2 border border-gray-200 rounded-xl text-[13px] font-medium text-gray-700 hover:bg-gray-50 transition-colors"
                >
                  Đóng
                </button>
                <button
                  type="button"
                  onClick={() => {
                    const acc = viewingAccount;
                    handleOpenEdit(acc);
                  }}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-[13px] font-medium transition-colors flex items-center gap-1.5 shadow-sm"
                >
                  <Edit2 className="w-3.5 h-3.5" />
                  Chỉnh sửa
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Edit Account Modal */}
      {editingAccount && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-black/50 backdrop-blur-sm animate-in fade-in duration-150" onClick={() => setEditingAccount(null)}>
          <div className="bg-white rounded-2xl shadow-xl w-full max-w-lg overflow-hidden border border-gray-100 p-6 space-y-4 animate-in zoom-in-95 duration-150" onClick={e => e.stopPropagation()}>
            <div className="flex justify-between items-center pb-3 border-b border-gray-100">
              <h3 className="text-lg font-bold text-gray-900 flex items-center gap-2">
                <Edit2 className="w-4 h-4 text-indigo-600" />
                Chỉnh sửa tài khoản Facebook
              </h3>
              <button 
                onClick={() => setEditingAccount(null)}
                className="p-1 rounded-lg text-gray-400 hover:text-gray-600 hover:bg-gray-100 transition-colors"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveEdit} className="space-y-4">
              <div>
                <label className="block text-[13px] font-medium text-gray-700 mb-1">Tên gợi nhớ *</label>
                <input
                  type="text"
                  required
                  value={editAccountForm.name}
                  onChange={e => setEditAccountForm({ ...editAccountForm, name: e.target.value })}
                  placeholder="Clone 1, TK Chính..."
                  className="w-full px-3.5 py-2 border border-gray-200 rounded-xl text-[13px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block text-[13px] font-medium text-gray-700 mb-1">Khóa bí mật 2FA (Secret Key)</label>
                <input
                  type="text"
                  value={editAccountForm.twoFactorCode}
                  onChange={e => setEditAccountForm({ ...editAccountForm, twoFactorCode: e.target.value })}
                  placeholder="JBSWY3DPEHPK3PXP..."
                  className="w-full px-3.5 py-2 border border-gray-200 rounded-xl text-[13px] font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block text-[13px] font-medium text-gray-700 mb-1">Proxy mạng</label>
                <input
                  type="text"
                  value={editAccountForm.proxy}
                  onChange={e => setEditAccountForm({ ...editAccountForm, proxy: e.target.value })}
                  placeholder="http://user:pass@ip:port hoặc http://ip:port"
                  className="w-full px-3.5 py-2 border border-gray-200 rounded-xl text-[13px] font-mono focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>

              <div>
                <label className="block text-[13px] font-medium text-gray-700 mb-1">Trạng thái tài khoản</label>
                <select
                  value={editAccountForm.status}
                  onChange={e => setEditAccountForm({ ...editAccountForm, status: e.target.value as any })}
                  className="w-full px-3.5 py-2 border border-gray-200 rounded-xl text-[13px] focus:outline-none focus:ring-2 focus:ring-indigo-500"
                >
                  <option value="LIVE" disabled>Hoạt động (Kiểm tra phiên để mở lại)</option>
                  <option value="SESSION_EXPIRED" disabled>Cần đăng nhập</option>
                  <option value="CHECKPOINT">Checkpoint</option>
                  <option value="DEAD">Đã chết (DEAD)</option>
                </select>
              </div>

              <div className="flex justify-end gap-2 pt-4 border-t border-gray-100">
                <button
                  type="button"
                  onClick={() => setEditingAccount(null)}
                  className="px-4 py-2 border border-gray-200 rounded-xl text-[13px] font-medium text-gray-700 hover:bg-gray-50 transition-colors"
                >
                  Hủy
                </button>
                <button
                  type="submit"
                  disabled={isUpdatingAccount}
                  className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-xl text-[13px] font-medium transition-colors shadow-sm disabled:opacity-50"
                >
                  {isUpdatingAccount ? 'Đang lưu...' : 'Lưu thay đổi'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
