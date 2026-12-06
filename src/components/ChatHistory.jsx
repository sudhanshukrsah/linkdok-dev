import { useState, useEffect } from 'react';
import {
  MessageSquare,
  PanelLeftClose,
  PanelLeftOpen,
  Home,
  Sparkles,
  Plus,
  Trash2,
  Bot,
  Pencil,
  AppWindow,
  SquarePen,
  Image as ImageIcon
} from 'lucide-react';
import './ChatHistory.css';

const FREE_CHAT_MODELS = ['GLM 5.3', 'Kimi K3', 'Nemotron 3 Ultra', 'GPT-OSS 20B'];

function ChatHistory({
  categories,
  activeCategory,
  onSelectCategory,
  onGoHome,
  isOpen,
  onToggleSidebar,
  isCollapsed,
  onToggleCollapse,
  // Free chat props
  freeChatSessions,
  activeFreeSession,
  onOpenFreeChat,
  onNewFreeChat,
  onDeleteFreeSession,
  isFreeChat,
  // Custom app props
  customApps = [],
  activeCustomApp,
  onOpenCustomApp,
  onCreateCustomApp,
  onEditCustomApp,
  onDeleteCustomApp,
}) {
  const [modelIdx, setModelIdx] = useState(0);
  const [modelVisible, setModelVisible] = useState(true);

  // Cycle through model names with fade animation
  useEffect(() => {
    const cycle = setInterval(() => {
      setModelVisible(false);
      setTimeout(() => {
        setModelIdx(i => (i + 1) % FREE_CHAT_MODELS.length);
        setModelVisible(true);
      }, 300);
    }, 2000);
    return () => clearInterval(cycle);
  }, []);

  return (
    <>
      {isOpen && (
        <div
          className="sidebar-overlay"
          onClick={onToggleSidebar}
        />
      )}
      <aside className={`chat-history ${isOpen ? 'open' : ''} ${isCollapsed ? 'collapsed' : ''}`}>
        {isCollapsed ? (
          // Collapsed sidebar — icons only
          <div className="collapsed-sidebar">
            <button className="collapsed-btn" onClick={onToggleCollapse} title="Expand sidebar">
              <PanelLeftOpen size={20} />
            </button>
            <button className="collapsed-btn" onClick={onGoHome} title="Home">
              <Home size={20} />
            </button>
            <button
              className={`collapsed-btn ${isFreeChat ? 'active' : ''}`}
              onClick={onNewFreeChat}
              title="Try AI Models"
            >
              <Sparkles size={20} />
            </button>
            <div className="collapsed-chats">
              <button
                className="collapsed-btn"
                onClick={onCreateCustomApp}
                title="Create New App"
              >
                <AppWindow size={20} />
              </button>
              {customApps.slice(0, 5).map(app => (
                <button
                  key={app.id}
                  className={`collapsed-btn ${app.id === activeCustomApp?.id ? 'active' : ''}`}
                  onClick={() => onOpenCustomApp(app)}
                  title={app.name}
                >
                  <Bot size={20} />
                </button>
              ))}
              {categories.slice(0, 5).map(category => (
                <button
                  key={category.id}
                  className={`collapsed-btn ${category.id === activeCategory?.id ? 'active' : ''}`}
                  onClick={() => onSelectCategory(category)}
                  title={category.name}
                >
                  <MessageSquare size={20} />
                </button>
              ))}
            </div>
          </div>
        ) : (
          // Expanded sidebar
          <>
            <div className="chat-history-header">
              <button className="home-btn" onClick={onGoHome} title="Go to home">
                <Home size={20} />
                <span>Home</span>
              </button>
              <button
                className="sidebar-toggle-btn"
                onClick={isOpen ? onToggleSidebar : onToggleCollapse}
                title="Close sidebar"
              >
                <PanelLeftClose size={20} />
              </button>
            </div>

            {/* ── New Chat button ── */}
            <div className="free-chat-entry">
              <button
                className={`free-chat-btn new-thread-btn ${isFreeChat ? 'active' : ''}`}
                onClick={onNewFreeChat}
                title="Start a new chat"
              >
                <SquarePen size={15} className="free-chat-icon" />
                <span className="free-chat-label">New Chat</span>
                <Plus size={14} className="free-chat-plus" />
              </button>
            </div>

            <div className="chat-list">
              {/* Custom apps */}
              <div className="chat-group apps-group">
                <div className="chat-group-label apps-label-row">
                  <span>Apps</span>
                  <button className="apps-create-mini" onClick={onCreateCustomApp} title="Create New App">
                    <Plus size={13} />
                  </button>
                </div>
                {customApps.length > 0 && customApps.map(app => (
                  <div
                    key={app.id}
                    className={`chat-item app-chat-item ${activeCustomApp?.id === app.id ? 'active' : ''}`}
                  >
                    <button
                      className="chat-item-button"
                      onClick={() => onOpenCustomApp(app)}
                    >
                      <Bot size={15} />
                      <span className="chat-title">{app.name}</span>
                    </button>
                    <button
                      className="chat-delete-btn app-edit-btn"
                      onClick={(e) => { e.stopPropagation(); onEditCustomApp(app); }}
                      title="Edit app"
                    >
                      <Pencil size={13} />
                    </button>
                    <button
                      className="chat-delete-btn"
                      onClick={(e) => { e.stopPropagation(); onDeleteCustomApp(app.id); }}
                      title="Delete app"
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </div>

              {/* Free chat sessions */}
              {freeChatSessions && freeChatSessions.length > 0 && (
                <div className="chat-group">
                  <div className="chat-group-label">Chats</div>
                  {freeChatSessions.map(session => {
                    const isImgThread = /^\/image\b/i.test(session.title || '');
                    const cleanTitle = (session.title || 'New Chat').replace(/^\/image\s+/i, '');
                    return (
                    <div
                      key={session.id}
                      className={`chat-item ${activeFreeSession?.id === session.id ? 'active' : ''}`}
                    >
                      <button
                        className="chat-item-button"
                        onClick={() => onOpenFreeChat(session)}
                      >
                        {isImgThread ? <ImageIcon size={14} className="chat-row-icon" /> : <MessageSquare size={14} className="chat-row-icon" />}
                        <span className="chat-title">{cleanTitle}</span>
                      </button>
                      <button
                        className="chat-delete-btn"
                        onClick={(e) => { e.stopPropagation(); onDeleteFreeSession(session.id); }}
                        title="Delete chat"
                      >
                        <Trash2 size={13} />
                      </button>
                    </div>
                    );
                  })}
                </div>
              )}

              {/* Category chats */}
              {categories.length === 0 ? (
                <div className="empty-chat-history">
                  <MessageSquare size={32} />
                  <p>No categories yet</p>
                  <p className="empty-subtitle">Create a category to start chatting</p>
                </div>
              ) : (
                <div className="chat-group">
                  <div className="chat-group-label">Categories</div>
                  {categories.map(category => (
                    <div
                      key={category.id}
                      className={`chat-item ${category.id === activeCategory?.id ? 'active' : ''}`}
                    >
                      <button
                        className="chat-item-button"
                        onClick={() => onSelectCategory(category)}
                      >
                        <MessageSquare size={16} />
                        <span className="chat-title">{category.name}</span>
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}
      </aside>
    </>
  );
}

export default ChatHistory;
