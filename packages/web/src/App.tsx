import { useCallback, useEffect, useRef, useState } from 'react';
import { Loader2, MessageSquare, ShieldAlert } from 'lucide-react';
import { CrewProvider, useCrew } from './context/CrewContext.tsx';
import type { JumpTarget } from './lib/jump.ts';
import { selectPendingApprovalCount, selectSortedChats } from './lib/store.ts';
import { ApprovalInbox } from './components/ApprovalInbox.tsx';
import { ChatView } from './components/ChatView.tsx';
import { CreateBotModal } from './components/CreateBotModal.tsx';
import { CreateRoomModal } from './components/CreateRoomModal.tsx';
import { LoginView } from './components/LoginView.tsx';
import { ScreenDrawer } from './components/ScreenDrawer.tsx';
import { SearchModal } from './components/SearchModal.tsx';
import { Sidebar } from './components/Sidebar.tsx';

type ActiveView =
  | { kind: 'empty' }
  | { kind: 'chat'; chatId: string }
  | { kind: 'approvals' };

function WorkspaceShell() {
  const { authStatus, store, setActiveChatId } = useCrew();
  const [view, setView] = useState<ActiveView>({ kind: 'empty' });
  const [showCreateBot, setShowCreateBot] = useState(false);
  const [showCreateRoom, setShowCreateRoom] = useState(false);
  const [showSearch, setShowSearch] = useState(false);
  const [screenBotId, setScreenBotId] = useState<string | null>(null);
  const [jumpTarget, setJumpTarget] = useState<JumpTarget | null>(null);
  const jumpSeqRef = useRef(0);

  const selectChat = useCallback(
    (chatId: string) => {
      setJumpTarget(null);
      setView({ kind: 'chat', chatId });
      setActiveChatId(chatId);
    },
    [setActiveChatId],
  );

  const handleJumpToMessage = useCallback(
    (hit: { chatId: string; messageId: string; seq: number }) => {
      const jumpId = ++jumpSeqRef.current;
      setJumpTarget({ jumpId, ...hit });
      setView({ kind: 'chat', chatId: hit.chatId });
      setActiveChatId(hit.chatId);
    },
    [setActiveChatId],
  );

  const handleJumpComplete = useCallback((jumpId: number) => {
    setJumpTarget((cur) => (cur && cur.jumpId === jumpId ? null : cur));
  }, []);

  const selectApprovals = useCallback(() => {
    setJumpTarget(null);
    setView({ kind: 'approvals' });
    setActiveChatId(null);
  }, [setActiveChatId]);

  const selectEmpty = useCallback(() => {
    setJumpTarget(null);
    setView({ kind: 'empty' });
    setActiveChatId(null);
  }, [setActiveChatId]);

  // Global ⌘K / Ctrl+K shortcut to open search modal
  useEffect(() => {
    if (authStatus !== 'authenticated') return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setShowSearch((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [authStatus]);

  // Reset view if selected chat was removed
  useEffect(() => {
    if (view.kind === 'chat' && Object.keys(store.chats).length > 0 && !store.chats[view.chatId]) {
      selectEmpty();
    }
  }, [view, store.chats, selectEmpty]);

  // Update document title with pending approvals badge count
  const pendingCount = selectPendingApprovalCount(store);
  useEffect(() => {
    document.title = pendingCount > 0 ? `(${pendingCount}) Crew` : 'Crew';
  }, [pendingCount]);

  if (authStatus === 'checking') {
    return (
      <div className="flex h-full items-center justify-center bg-slate-950 text-slate-300">
        <div className="flex items-center gap-2 text-sm">
          <Loader2 className="h-4 w-4 animate-spin text-indigo-400" />
          <span>正在连接 Crew…</span>
        </div>
      </div>
    );
  }

  if (authStatus === 'unauthenticated') {
    return <LoginView />;
  }

  const sortedChats = selectSortedChats(store);
  const screenBot = screenBotId ? store.bots[screenBotId] : undefined;
  const mobileShowingDetail = view.kind !== 'empty';

  return (
    <div className="flex h-full w-full overflow-hidden bg-slate-100">
      {/* Left column: Sidebar (full width on mobile when no detail open, fixed width on md+) */}
      <div
        className={`h-full w-full shrink-0 border-r border-slate-200 md:block md:w-80 lg:w-[340px] ${
          mobileShowingDetail ? 'hidden' : 'block'
        }`}
      >
        <Sidebar
          selectedView={view}
          onSelectChat={selectChat}
          onSelectApprovals={selectApprovals}
          onOpenCreateBot={() => setShowCreateBot(true)}
          onOpenCreateRoom={() => setShowCreateRoom(true)}
          onOpenSearch={() => setShowSearch(true)}
        />
      </div>

      {/* Right column: Main view (Chat / Approvals / Empty desktop placeholder) */}
      <main
        className={`h-full min-w-0 flex-1 ${
          mobileShowingDetail ? 'block' : 'hidden md:block'
        }`}
      >
        {view.kind === 'chat' ? (
          <ChatView
            key={view.chatId}
            chatId={view.chatId}
            jumpTarget={jumpTarget && jumpTarget.chatId === view.chatId ? jumpTarget : null}
            onJumpComplete={handleJumpComplete}
            onBack={selectEmpty}
            onOpenScreen={(botId) => setScreenBotId(botId)}
            onOpenApprovals={selectApprovals}
            onChatDeleted={selectEmpty}
          />
        ) : view.kind === 'approvals' ? (
          <ApprovalInbox
            onBack={selectEmpty}
            onJumpToChat={selectChat}
            onOpenScreen={(botId) => setScreenBotId(botId)}
          />
        ) : (
          <div className="flex h-full flex-col items-center justify-center bg-slate-50 p-8 text-center">
            <div className="mb-4 flex h-14 w-14 items-center justify-center rounded-2xl bg-white text-indigo-600 shadow-xs ring-1 ring-slate-200">
              <MessageSquare className="h-7 w-7" />
            </div>
            <h2 className="text-base font-semibold text-slate-800">选择一个会话开始对话</h2>
            <p className="mt-1 max-w-xs text-xs leading-relaxed text-slate-500">
              {sortedChats.length > 0
                ? '从左侧列表选择 Bot 单聊或群聊，或查看审批收件箱处理待确认请求。'
                : '点击左侧按钮新建 Bot 或群聊。'}
            </p>
            {pendingCount > 0 ? (
              <button
                type="button"
                onClick={selectApprovals}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-amber-500 px-4 py-2 text-xs font-semibold text-white shadow-xs hover:bg-amber-600"
              >
                <ShieldAlert className="h-4 w-4" />
                <span>查看 {pendingCount} 项待审批</span>
              </button>
            ) : null}
          </div>
        )}
      </main>

      {showCreateBot ? (
        <CreateBotModal
          onClose={() => setShowCreateBot(false)}
          onCreated={(chatId) => {
            setShowCreateBot(false);
            selectChat(chatId);
          }}
        />
      ) : null}

      {showCreateRoom ? (
        <CreateRoomModal
          onClose={() => setShowCreateRoom(false)}
          onCreated={(roomId) => {
            setShowCreateRoom(false);
            selectChat(roomId);
          }}
        />
      ) : null}

      {showSearch ? (
        <SearchModal
          onClose={() => setShowSearch(false)}
          onSelectChat={selectChat}
          onJumpToMessage={handleJumpToMessage}
        />
      ) : null}

      {screenBotId ? (
        <ScreenDrawer
          botId={screenBotId}
          botName={screenBot?.name ?? screenBotId}
          onClose={() => setScreenBotId(null)}
        />
      ) : null}
    </div>
  );
}

export function App() {
  return (
    <CrewProvider>
      <WorkspaceShell />
    </CrewProvider>
  );
}
