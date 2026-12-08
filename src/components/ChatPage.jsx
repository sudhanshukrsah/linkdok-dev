import { useState, useEffect, useRef, useCallback } from "react";
import { Send, Square, Moon, Sun, Copy, Edit2, Check, Trash2, Menu, Paperclip, X, ChevronDown, Image, Sparkles, HelpCircle, Mic, MicOff, Globe2, ExternalLink, Eye, Brain, Code2, FileText, RotateCcw, Download } from "lucide-react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { oneDark } from "react-syntax-highlighter/dist/esm/styles/prism";
import * as pdfjsLib from "pdfjs-dist";
import { askTutor } from "../utils/aiTutor";
import { fetchLiveModels, fetchMediaModels, FALLBACK_MEDIA_MODELS, AUTO_MODEL_OPTION, getHealthTone, formatLatencyBadge } from "../utils/modelRegistryClient";
import { SLASH_MEDIA_COMMANDS, parseSlashMediaCommand, detectMediaIntent, generateMedia, ASPECT_RATIOS, resolveAspectRatioDimensions } from "../utils/mediaClient";
import { ImageGenerationLoader } from "./ImageGenerationLoader";
import { WorkflowBlock, StickyNotesBlock, CompareBlock, MermaidBlock } from "./VisualBlocks";
import { exportChatToPDF, detectPDFIntent, reformatContentForPDF } from "./ChatExportPDF";
import "./ChatPage.css";

// Strip per-token backgrounds from oneDark so the dark base shows through cleanly
const cleanDark = Object.fromEntries(
  Object.entries(oneDark).map(([token, style]) => [
    token,
    { ...style, background: undefined, backgroundColor: undefined },
  ])
);

// Set pdfjs worker
pdfjsLib.GlobalWorkerOptions.workerSrc = new URL(
  'pdfjs-dist/build/pdf.worker.min.mjs',
  import.meta.url
).toString();

// File type helpers
const IMAGE_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/svg+xml"];
const TEXT_TYPES = ["text/plain", "text/markdown", "text/csv", "text/javascript", "text/typescript",
  "application/json", "application/xml", "text/html", "text/css"];
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB per image
const MAX_TEXT_BYTES = 500 * 1024;       // 500 KB for text files
const MAX_PDF_BYTES = 20 * 1024 * 1024; // 20 MB for PDFs
const MAX_IMAGES = 5;                // max images per message
const ATTACHMENT_ONLY_PROMPT = "Please analyze the attached image or file. If it contains text, read it and explain the important details.";

function toFriendlyClientError(err, fallback = "Something went wrong. Please try again.") {
  const raw = String(err?.message || "");
  if (!raw || /\{|NVIDIA|function|account|http\s*\d{3}|all candidate/i.test(raw)) {
    return fallback;
  }
  return raw;
}

function sourceDomain(url) {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "Web source";
  }
}

// Custom code block renderer for ReactMarkdown
function CodeBlock({ node, inline, className, children, ...props }) {
  const [copied, setCopied] = useState(false);
  const match = /language-(\w+)/.exec(className || "");
  const language = match ? match[1] : "";
  const code = String(children).replace(/\n$/, "");

  const handleCopyCode = () => {
    navigator.clipboard.writeText(code);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  if (!inline && (match || code.includes("\n"))) {
    const fallbackCodeBlock = (
      <div className="code-block-wrapper">
        <div className="code-block-header">
          <span className="code-block-lang">{language || "code"}</span>
          <button className="code-copy-btn" onClick={handleCopyCode} title="Copy code">
            {copied ? <Check size={13} /> : <Copy size={13} />}
            <span>{copied ? "Copied!" : "Copy"}</span>
          </button>
        </div>
        <SyntaxHighlighter
          style={cleanDark}
          language={language || "text"}
          PreTag="div"
          customStyle={{
            margin: 0,
            borderRadius: "0 0 8px 8px",
            fontSize: "0.85rem",
            lineHeight: "1.6",
            padding: "1rem 1.25rem",
            background: "#0d1117",
          }}
          {...props}
        >
          {code}
        </SyntaxHighlighter>
      </div>
    );

    const langLower = language.toLowerCase();
    if (langLower === "workflow") return <WorkflowBlock code={code} fallback={fallbackCodeBlock} />;
    if (langLower === "sticky") return <StickyNotesBlock code={code} fallback={fallbackCodeBlock} />;
    if (langLower === "compare") return <CompareBlock code={code} fallback={fallbackCodeBlock} />;
    if (langLower === "mermaid") return <MermaidBlock code={code} fallback={fallbackCodeBlock} />;

    return fallbackCodeBlock;
  }
  return (
    <code className={`inline-code ${className || ""}`} {...props}>
      {children}
    </code>
  );
}

function ChatPage({
  category,
  messages,
  onUpdateMessages,
  resourceContents,
  isPreparingChat,
  isDarkMode,
  onToggleTheme,
  onToggleSidebar,
  isPlayground = false,
  customApp = null,
  globalMemory = null,
  appMemory = null,
  onMemoryUpdate = null,
}) {
  const [input, setInput] = useState("");
  const [isLoading, setIsLoading] = useState(false);
  const [isStreaming, setIsStreaming] = useState(false);
  const [streamingContent, setStreamingContent] = useState("");
  const [editingIndex, setEditingIndex] = useState(null);
  const [editingText, setEditingText] = useState("");
  const [copiedIndex, setCopiedIndex] = useState(null);
  const [attachments, setAttachments] = useState([]);     // [{name, type:"image"|"text", data, mimeType, preview?}]
  const [selectedModel, setSelectedModel] = useState("auto");
  const [modelsList, setModelsList] = useState([AUTO_MODEL_OPTION]);
  const [mediaModels, setMediaModels] = useState(FALLBACK_MEDIA_MODELS);
  const [selectedImageModel, setSelectedImageModel] = useState(FALLBACK_MEDIA_MODELS.image[0].id);
  const [selectedAspectRatio, setSelectedAspectRatio] = useState("auto");
  const [imageModelDropOpen, setImageModelDropOpen] = useState(false);
  const [aspectDropOpen, setAspectDropOpen] = useState(false);
  const [modelDropOpen, setModelDropOpen] = useState(false);
  const [attachError, setAttachError] = useState("");
  const [voiceError, setVoiceError] = useState("");
  const [voiceInterim, setVoiceInterim] = useState("");
  const [isListening, setIsListening] = useState(false);
  const [isDragActive, setIsDragActive] = useState(false);
  const [rateLimitMsg, setRateLimitMsg] = useState("");
  const [thinkingMode, setThinkingMode] = useState("auto"); // 'auto' | 'on' | 'off'
  const [thinkingContent, setThinkingContent] = useState("");     // live reasoning tokens
  const [slashIndex, setSlashIndex] = useState(0);
  const [pendingMediaConfirm, setPendingMediaConfirm] = useState(null);
  const [mediaProgress, setMediaProgress] = useState(null);
  const [activeToolStatus, setActiveToolStatus] = useState(null);
  const isImageMode = /^\/image\b/i.test(input.trim()) || mediaProgress?.type === "image";
  const attachmentsDisabled = isImageMode;

  const messagesEndRef = useRef(null);
  const chatMessagesRef = useRef(null);   // the scrollable container
  const textareaRef = useRef(null);
  const fileInputRef = useRef(null);
  const abortRef = useRef(null);
  const streamAccumRef = useRef("");
  const streamFrameRef = useRef(null);
  const modelDropRef = useRef(null);
  const imageModelDropRef = useRef(null);
  const aspectDropRef = useRef(null);
  const rateLimitTimerRef = useRef(null);   // auto-clear the rate-limit banner
  const userStoppedRef = useRef(false);  // distinguish user-stop from external aborts
  const thinkingAccumRef = useRef("");     // accumulates reasoning_content tokens
  const thinkingFrameRef = useRef(null);
  const speechRecRef = useRef(null);
  const dragDepthRef = useRef(0);
  const [isUserScrolledUp, setIsUserScrolledUp] = useState(false);

  // Smart scroll: only auto-scroll if user is already near the bottom
  const scrollToBottom = useCallback((force = false) => {
    const el = chatMessagesRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    if (force || distFromBottom < 120) {
      messagesEndRef.current?.scrollIntoView({ behavior: "smooth" });
    }
  }, []);

  // Detect if user has scrolled up manually
  const handleMessagesScroll = useCallback(() => {
    const el = chatMessagesRef.current;
    if (!el) return;
    const distFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
    setIsUserScrolledUp(distFromBottom > 120);
  }, []);

  // Scroll to bottom when new messages arrive (force only on new message, not streaming chunks)
  useEffect(() => {
    scrollToBottom(true); // new confirmed message — always scroll
  }, [messages]); // eslint-disable-line react-hooks/exhaustive-deps

  // During streaming, scroll only if user hasn't scrolled away
  useEffect(() => {
    scrollToBottom(false);
  }, [streamingContent]); // eslint-disable-line react-hooks/exhaustive-deps

  // Auto-resize textarea
  useEffect(() => {
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = textareaRef.current.scrollHeight + "px";
    }
  }, [input]);

  // Reset on category change
  useEffect(() => {
    setEditingIndex(null);
    setEditingText("");
    setInput("");
    setAttachments([]);
    setAttachError("");
    setVoiceError("");
    setVoiceInterim("");
  }, [category.id]);

  // Cleanup transient controllers
  useEffect(() => {
    return () => {
      clearTimeout(rateLimitTimerRef.current);
      speechRecRef.current?.stop?.();
      cancelAnimationFrame(streamFrameRef.current);
      cancelAnimationFrame(thinkingFrameRef.current);
    };
  }, []);

  // Close model dropdowns on outside click
  useEffect(() => {
    const handler = (e) => {
      if (modelDropRef.current && !modelDropRef.current.contains(e.target)) {
        setModelDropOpen(false);
      }
      if (imageModelDropRef.current && !imageModelDropRef.current.contains(e.target)) {
        setImageModelDropOpen(false);
      }
      if (aspectDropRef.current && !aspectDropRef.current.contains(e.target)) {
        setAspectDropOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // -- Streaming helper --------------------------------------------
  const createChunkHandler = useCallback(() => {
    streamAccumRef.current = "";
    // Batch DOM updates to ~60fps via rAF for smooth rendering
    return (token) => {
      streamAccumRef.current += token;
      if (!streamFrameRef.current) {
        streamFrameRef.current = requestAnimationFrame(() => {
          setStreamingContent(streamAccumRef.current);
          // Once actual content starts, hide the thinking bubble
          setThinkingContent("");
          streamFrameRef.current = null;
        });
      }
    };
  }, []);

  // -- Thinking chunk handler (reasoning_content tokens) -----------
  const createThinkingChunkHandler = useCallback(() => {
    thinkingAccumRef.current = "";
    return (token) => {
      thinkingAccumRef.current += token;
      // Reasoning streams can be extremely token-heavy. Batch UI updates and
      // retain only the recent trace shown in the bubble to keep chat responsive.
      if (!thinkingFrameRef.current) {
        thinkingFrameRef.current = requestAnimationFrame(() => {
          setThinkingContent(thinkingAccumRef.current.slice(-2000));
          thinkingFrameRef.current = null;
        });
      }
    };
  }, []);

  // -- File attachment ---------------------------------------------

  // Extract text from a PDF file using pdfjs-dist
  const extractPdfText = async (file) => {
    const arrayBuffer = await file.arrayBuffer();
    const pdf = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
    let fullText = '';
    for (let i = 1; i <= pdf.numPages; i++) {
      const page = await pdf.getPage(i);
      const content = await page.getTextContent();
      const pageText = content.items.map(item => item.str).join(' ');
      fullText += `--- Page ${i} ---\n${pageText}\n`;
    }
    return { text: fullText, pages: pdf.numPages };
  };

  useEffect(() => {
    if (attachmentsDisabled && attachments.length > 0) {
      setAttachments([]);
    }
  }, [attachmentsDisabled, attachments.length]);

  const processIncomingFiles = useCallback(async (files) => {
    if (attachmentsDisabled) {
      setAttachError("Attachments are disabled during image generation.");
      return;
    }
    setAttachError("");
    if (!files.length) return;
    let imageCount = attachments.filter(a => a.type === "image").length;
    const queuedKeys = new Set(
      attachments.map(a => `${a.name || "file"}::${a.mimeType || ""}::${a.size ?? -1}`)
    );

    for (const file of files) {
      const fileKey = `${file.name || "file"}::${file.type || ""}::${file.size}`;
      if (queuedKeys.has(fileKey)) continue;

      if (IMAGE_TYPES.includes(file.type)) {
        if (imageCount >= MAX_IMAGES) {
          setAttachError(`Max ${MAX_IMAGES} images per message`);
          continue;
        }
        if (file.size > MAX_IMAGE_BYTES) {
          setAttachError(`${file.name}: image too large (max 5 MB)`);
          continue;
        }
        const data = await readAsDataURL(file);
        setAttachments(prev => [...prev, { name: file.name, type: "image", data, mimeType: file.type, preview: data, size: file.size }]);
        queuedKeys.add(fileKey);
        imageCount += 1;

      } else if (file.type === "application/pdf" || file.name.toLowerCase().endsWith(".pdf")) {
        if (file.size > MAX_PDF_BYTES) {
          setAttachError(`${file.name}: PDF too large (max 20 MB)`);
          continue;
        }
        try {
          setAttachError(`Reading ${file.name}…`);
          const { text, pages } = await extractPdfText(file);
          setAttachError("");
          if (!text.trim()) {
            setAttachError(`${file.name}: could not extract text (scanned image PDF is not supported)`);
            continue;
          }
          setAttachments(prev => [...prev, {
            name: file.name,
            type: "text",
            data: text,
            mimeType: "application/pdf",
            pages,
            size: file.size
          }]);
          queuedKeys.add(fileKey);
        } catch (err) {
          setAttachError(`${file.name}: failed to read PDF — ${err.message}`);
        }

      } else if (TEXT_TYPES.includes(file.type) || file.name.match(/\.(txt|md|csv|json|js|ts|jsx|tsx|py|html|css|xml)$/i)) {
        if (file.size > MAX_TEXT_BYTES) {
          setAttachError(`${file.name}: file too large (max 500 KB)`);
          continue;
        }
        const data = await readAsText(file);
        setAttachments(prev => [...prev, { name: file.name, type: "text", data, mimeType: file.type, size: file.size }]);
        queuedKeys.add(fileKey);
      } else {
        setAttachError(`${file.name}: unsupported file type`);
      }
    }
  }, [attachments, attachmentsDisabled]);

  const handleFileSelect = async (e) => {
    const files = Array.from(e.target.files || []);
    e.target.value = "";
    await processIncomingFiles(files);
  };

  const handleInputPaste = async (e) => {
    const fromFiles = Array.from(e.clipboardData?.files || []);
    const fromItems = Array.from(e.clipboardData?.items || [])
      .filter(item => item.kind === "file")
      .map(item => item.getAsFile())
      .filter(Boolean);
    // Prefer one clipboard source only. In many browsers `items` and `files`
    // contain the same image, which causes duplicate attachments.
    const files = fromItems.length ? fromItems : fromFiles;
    if (!files.length) return;
    e.preventDefault();
    await processIncomingFiles(files);
  };

  const hasDraggedFiles = (event) => Array.from(event.dataTransfer?.types || []).includes("Files");

  const handleDragEnter = (e) => {
    if (attachmentsDisabled || !hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current += 1;
    setIsDragActive(true);
  };

  const handleDragOver = (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    setIsDragActive(true);
  };

  const handleDragLeave = (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setIsDragActive(false);
  };

  const handleDrop = async (e) => {
    if (!hasDraggedFiles(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepthRef.current = 0;
    setIsDragActive(false);
    const files = Array.from(e.dataTransfer?.files || []);
    await processIncomingFiles(files);
  };

  const isSpeechRecognitionSupported = () =>
    typeof window !== "undefined" && ("SpeechRecognition" in window || "webkitSpeechRecognition" in window);

  const stopVoiceInput = useCallback(() => {
    speechRecRef.current?.stop?.();
  }, []);

  const ensureMicPermission = async () => {
    if (!navigator?.mediaDevices?.getUserMedia) return true;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach(track => track.stop());
      return true;
    } catch (err) {
      const secureHint = window.isSecureContext
        ? "Mic permission blocked. Browser site settings me microphone allow karo."
        : "Voice input ke liye HTTPS ya localhost required hai.";
      const permissionErrors = ["NotAllowedError", "PermissionDeniedError", "SecurityError"];
      if (permissionErrors.includes(err?.name)) setVoiceError(secureHint);
      else setVoiceError("Microphone access failed. Mic device aur browser settings check karo.");
      return false;
    }
  };

  const handleVoiceInput = async () => {
    if (isListening) {
      stopVoiceInput();
      return;
    }
    if (!isSpeechRecognitionSupported()) {
      setVoiceError("Voice input is not supported in this browser.");
      return;
    }

    setVoiceError("");
    setVoiceInterim("");
    const hasPermission = await ensureMicPermission();
    if (!hasPermission) return;

    // Ensure we don't reuse a stale recognizer instance.
    speechRecRef.current?.stop?.();
    speechRecRef.current = null;

    const SpeechRecognitionClass = window.SpeechRecognition || window.webkitSpeechRecognition;
    const recognizer = new SpeechRecognitionClass();
    speechRecRef.current = recognizer;
    recognizer.lang = "en-IN";
    recognizer.continuous = true;
    recognizer.interimResults = true;
    recognizer.maxAlternatives = 1;

    recognizer.onstart = () => setIsListening(true);

    recognizer.onresult = (event) => {
      let finalText = "";
      let interimText = "";
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const chunk = event.results[i][0]?.transcript || "";
        if (event.results[i].isFinal) finalText += chunk;
        else interimText += chunk;
      }

      if (finalText.trim()) {
        const normalized = finalText.trim();
        setInput(prev => prev ? `${prev.trimEnd()} ${normalized}` : normalized);
        setSelectedModel("auto");
      }
      setVoiceInterim(interimText.trim());
    };

    recognizer.onerror = (event) => {
      if (event.error !== "aborted") {
        const secureHint = window.isSecureContext
          ? "Mic permission blocked. Browser site settings me microphone allow karo."
          : "Voice input ke liye HTTPS ya localhost required hai.";
        const map = {
          "not-allowed": secureHint,
          "service-not-allowed": secureHint,
          "no-speech": "No speech detected. Please speak again.",
          "audio-capture": "No microphone found on this device.",
          "network": "Voice service network issue. Thoda der baad dubara try karo."
        };
        setVoiceError(map[event.error] || "Voice input failed. Please try again.");
      }
      setVoiceInterim("");
      setIsListening(false);
    };

    recognizer.onend = () => {
      setIsListening(false);
      setVoiceInterim("");
    };

    try {
      recognizer.start();
    } catch {
      setIsListening(false);
      setVoiceError("Voice input start nahi ho paaya. Please once page refresh karke try karo.");
    }
  };

  const readAsDataURL = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });

  const readAsText = (file) => new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = reject;
    reader.readAsText(file);
  });

  const removeAttachment = (idx) => setAttachments(prev => prev.filter((_, i) => i !== idx));

  // -- Rate limit helpers -----------------------------------------
  const showRateLimit = useCallback((sec) => {
    clearTimeout(rateLimitTimerRef.current);
    const s = Math.max(1, Math.round(sec));
    setRateLimitMsg(`Too many messages — please wait ${s}s before sending again.`);
    rateLimitTimerRef.current = setTimeout(() => setRateLimitMsg(""), s * 1000);
  }, []);

  // -- Stop generation ---------------------------------------------
  const handleStop = () => {
    userStoppedRef.current = true;
    abortRef.current?.abort();
  };

  // -- Core send logic ---------------------------------------------
  const sendMessage = async (
    questionText,
    conversationSoFar,
    currentAttachments = [],
    modelOverride = selectedModel
  ) => {
    abortRef.current = new AbortController();
    userStoppedRef.current = false;
    const onChunk = createChunkHandler();
    const onThinkingChunk = createThinkingChunkHandler();

    setIsLoading(true);
    setIsStreaming(true);
    setStreamingContent("");
    setThinkingContent("");
    setActiveToolStatus(null);

    try {
      const response = await askTutor(questionText, resourceContents, {
        onChunk,
        selectedModel: modelOverride,
        attachments: currentAttachments,
        signal: abortRef.current.signal,
        conversationHistory: conversationSoFar,
        playground: isPlayground,
        customApp,
        globalMemory,
        appMemory,
        thinkingMode,
        onThinkingChunk,
        onToolEvent: (ev) => {
          if (ev?.status === "running") {
            setActiveToolStatus(ev);
          } else if (ev?.status === "done") {
            setActiveToolStatus(null);
          }
        },
      });

      // Flush any pending rAF batch
      cancelAnimationFrame(streamFrameRef.current);
      streamFrameRef.current = null;

      return {
        role: "assistant",
        content: response.answer,
        metadata: {
          basedOnResources: response.basedOnResources,
          modelUsed: response.modelUsed,
          modelLabel: response.modelLabel,
          routedTier: response.routedTier,
          hedged: response.hedged,
          ttftMs: response.ttftMs,
          intent: response.intent,
          webSources: response.webSources,
          media: response.media,
        },
      };
    } catch (err) {
      if (err.name === "AbortError") {
        if (!userStoppedRef.current) {
          // Browser/server/network aborted the request. Keep any partial stream.
          return {
            role: "assistant",
            content: streamAccumRef.current ||
              "*(The connection ended before the model finished. Please retry, or use a deployed/runtime setup that allows longer streaming requests.)*",
            metadata: { aborted: true },
          };
        }
        // User pressed Stop — keep whatever was streamed
        return {
          role: "assistant",
          content: streamAccumRef.current || "*(Generation stopped)*",
          metadata: { stopped: true },
        };
      }
      throw err;
    } finally {
      cancelAnimationFrame(thinkingFrameRef.current);
      thinkingFrameRef.current = null;
      setIsStreaming(false);
      setIsLoading(false);
      setStreamingContent("");
      setThinkingContent("");
      setActiveToolStatus(null);
      streamAccumRef.current = "";
      thinkingAccumRef.current = "";
    }
  };

  const handleSubmit = async (e) => {
    e?.preventDefault();
    const userText = input.trim();
    const hasQueuedAttachments = attachments.length > 0;
    if ((!userText && !hasQueuedAttachments) || isLoading) return;

    // --- PDF export intent detection ---
    const pdfIntent = userText ? detectPDFIntent(userText) : false;
    if (pdfIntent) {
      const allResponses = messages.filter(m => m.role === "assistant");
      if (!allResponses.length) {
        setInput("");
        onUpdateMessages([...messages,
        { role: "user", content: userText },
        { role: "assistant", content: "Abhi koi AI response nahi hai export karne ke liye. Pehle kuch poochho!" },
        ]);
        return;
      }
      setInput("");
      const userMsg = { role: "user", content: userText };

      // Step 1 — show preparing message
      const preparingMsg = {
        role: "assistant",
        content: `📄 PDF taiyar ho raha hai…\n\nAI aapki request samajh ke relevant content select aur format kar raha hai — ek moment…`,
      };
      onUpdateMessages([...messages, userMsg, preparingMsg]);

      try {
        // Step 2 — AI reads full conversation + user's request, selects & formats
        const formattedContent = await reformatContentForPDF(messages, userText);

        // Step 3 — generate and download PDF
        await exportChatToPDF({
          messages,
          categoryName: customApp ? customApp.name : isPlayground ? "Playground" : category?.name,
          isPlayground,
          formattedContent,
        });

        // Step 4 — success
        const doneMsg = {
          role: "assistant",
          content: `✅ **PDF taiyar aur download ho gayi!**\n\nAI ne aapki request ke hisaab se relevant content select kiya, book-format mein structure kiya aur PDF banaya. **Downloads** folder mein dekho.`,
        };
        onUpdateMessages([...messages, userMsg, doneMsg]);

      } catch (err) {
        console.error("PDF export error:", err);
        onUpdateMessages([...messages, userMsg,
        { role: "assistant", content: "⚠️ PDF generate karne mein error aa gaya. Please dobara try karo." },
        ]);
      }
      return;
    }

    const snapshot = [...attachments];
    const questionForAI = userText || ATTACHMENT_ONLY_PROMPT;
    setInput("");
    setAttachments([]);
    setAttachError("");
    setVoiceError("");
    setVoiceInterim("");

    const userMsg = {
      role: "user",
      content: userText,
      attachments: snapshot.length ? snapshot : undefined,
    };

    // 1. Explicit slash command (/image)
    const slashCmd = parseSlashMediaCommand(userText);
    if (slashCmd) {
      if (!slashCmd.prompt) {
        setAttachError(`Add a description after /${slashCmd.type}, e.g. "/${slashCmd.type} a glowing teal crystal".`);
        return;
      }
      setInput("");
      setAttachments([]);
      setAttachError("");
      const newMessages = [...messages, userMsg];
      onUpdateMessages(newMessages);
      await runMediaGeneration({
        type: slashCmd.type,
        prompt: slashCmd.prompt,
        baseMessages: newMessages,
      });
      return;
    }

    // 2. Natural-language requests now go directly to LinkDok's Agentic CoT Planner in /api/chat
    //    (which decides automatically when to call web_search, extract_url, or generate_image).

    const newMessages = [...messages, userMsg];
    onUpdateMessages(newMessages);

    try {
      const assistantMsg = await sendMessage(questionForAI, messages, snapshot);
      onUpdateMessages([...newMessages, assistantMsg]);
      onMemoryUpdate?.(userText || "[Attachment]", assistantMsg);
    } catch (err) {
      console.error("Chat error:", err);
      if (err.rateLimited) {
        // Restore input so user can resend after the cooldown
        setInput(userText);
        onUpdateMessages(messages); // revert — remove the undelivered user message
        showRateLimit(err.retryAfter || 60);
      } else {
        onUpdateMessages([
          ...newMessages,
          {
            role: "assistant",
            content: toFriendlyClientError(err, "AI could not respond right now. Please try again."),
            metadata: {
              error: true,
              retryQuestion: questionForAI,
              retryAttachments: snapshot,
            },
          },
        ]);
      }
    }
  };

  const runMediaGeneration = async ({ type, prompt, model, inputImage, aspectRatio = selectedAspectRatio, baseMessages }) => {
    abortRef.current = new AbortController();
    setIsLoading(true);
    setMediaProgress({ type, prompt, status: "starting" });
    const resolvedMediaModel =
      model ||
      (type === "image" ? selectedImageModel : undefined);
    const dims = resolveAspectRatioDimensions(aspectRatio, prompt);

    try {
      const result = await generateMedia({
        type,
        prompt,
        model: resolvedMediaModel,
        options: {
          width: dims.width,
          height: dims.height,
          ...(inputImage ? { image: inputImage } : {}),
        },
        signal: abortRef.current.signal,
        onStatus: (status) => setMediaProgress({ type, prompt, status }),
      });
      onUpdateMessages([
        ...baseMessages,
        {
          role: "assistant",
          content: `Generated ${type} for: **${prompt}**`,
          metadata: {
            modelUsed: result.model || result.provider || "media-adapter",
            media: {
              type,
              url: result.url,
              prompt,
              model: result.model,
              provider: result.provider,
            },
          },
        },
      ]);
    } catch (err) {
      if (err.name === "AbortError") {
        onUpdateMessages([
          ...baseMessages,
          { role: "assistant", content: "*(Image generation stopped)*", metadata: { stopped: true } },
        ]);
        return;
      }
      onUpdateMessages([
        ...baseMessages,
        {
          role: "assistant",
          content: toFriendlyClientError(err, `Could not generate ${type} right now. Please try again.`),
          metadata: {
            error: true,
            mediaRetry: { type, prompt },
          },
        },
      ]);
    } finally {
      setMediaProgress(null);
      setIsLoading(false);
    }
  };

  const slashQuery = input.startsWith("/") && !/\s/.test(input) ? input.toLowerCase() : null;
  const filteredSlashCommands = slashQuery !== null
    ? SLASH_MEDIA_COMMANDS.filter(c => c.command.startsWith(slashQuery))
    : [];
  const slashMenuOpen = filteredSlashCommands.length > 0;

  const applySlashCommand = (cmd) => {
    setInput(`${cmd.command} `);
    setSlashIndex(0);
    textareaRef.current?.focus();
  };

  const handleKeyDown = (e) => {
    if (slashMenuOpen) {
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSlashIndex(i => (i + 1) % filteredSlashCommands.length);
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSlashIndex(i => (i - 1 + filteredSlashCommands.length) % filteredSlashCommands.length);
        return;
      }
      if (e.key === "Enter" || e.key === "Tab") {
        e.preventDefault();
        applySlashCommand(filteredSlashCommands[slashIndex] || filteredSlashCommands[0]);
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        setInput("");
        return;
      }
    }
    if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); handleSubmit(e); }
  };

  // -- Edit & re-ask -----------------------------------------------
  const handleSaveEdit = async (index) => {
    if (!editingText.trim()) return;
    const updated = [...messages];
    updated[index] = { ...updated[index], content: editingText.trim() };
    const kept = updated.slice(0, index + 1);
    onUpdateMessages(kept);
    setEditingIndex(null);
    setEditingText("");

    try {
      const assistantMsg = await sendMessage(editingText.trim(), kept.slice(0, -1));
      onUpdateMessages([...kept, assistantMsg]);
      onMemoryUpdate?.(editingText.trim(), assistantMsg);
    } catch (err) {
      console.error("Edit re-ask error:", err);
      if (err.rateLimited) {
        onUpdateMessages(kept.slice(0, -1)); // revert the edit too
        showRateLimit(err.retryAfter || 60);
      } else {
        onUpdateMessages([...kept, { role: "assistant", content: "Sorry, an error occurred." }]);
      }
    }
  };

  // -- Copy --------------------------------------------------------
  const handleCopy = async (content, idx) => {
    try { await navigator.clipboard.writeText(content); setCopiedIndex(idx); setTimeout(() => setCopiedIndex(null), 2000); }
    catch { }
  };

  // -- Retry failed assistant response -----------------------------
  const handleRetryMessage = async (msgIndex) => {
    if (isLoading) return;
    const failedMsg = messages[msgIndex];
    const mediaRetry = failedMsg?.metadata?.mediaRetry;
    if (mediaRetry) {
      const priorMessages = messages.slice(0, msgIndex);
      onUpdateMessages(priorMessages);
      await runMediaGeneration({ ...mediaRetry, baseMessages: priorMessages });
      return;
    }

    const retryQuestion = failedMsg?.metadata?.retryQuestion;
    if (!retryQuestion) return;

    const priorMessages = messages.slice(0, msgIndex);
    const retryAttachments = failedMsg?.metadata?.retryAttachments || [];
    onUpdateMessages(priorMessages);

    try {
      const assistantMsg = await sendMessage(retryQuestion, priorMessages.slice(0, -1), retryAttachments);
      onUpdateMessages([...priorMessages, assistantMsg]);
    } catch (err) {
      if (err.rateLimited) {
        showRateLimit(err.retryAfter || 60);
      } else {
        onUpdateMessages([
          ...priorMessages,
          {
            role: "assistant",
            content: toFriendlyClientError(err, "Retry failed. Please try again."),
            metadata: {
              error: true,
              retryQuestion,
              retryAttachments,
            },
          },
        ]);
      }
    }
  };

  // -- Clear -------------------------------------------------------
  const handleClear = () => {
    if (!messages.length) return;
    if (window.confirm("Clear this chat history? This cannot be undone.")) onUpdateMessages([]);
  };

  // -- Load live models from /api/models ---------------------------
  useEffect(() => {
    let mounted = true;
    fetchLiveModels().then((list) => {
      if (mounted && Array.isArray(list) && list.length) setModelsList(list);
    });
    fetchMediaModels().then((mm) => {
      if (mounted && mm) setMediaModels(mm);
    });
    return () => { mounted = false; };
  }, []);

  useEffect(() => {
    if (modelDropOpen) {
      fetchLiveModels().then((list) => {
        if (Array.isArray(list) && list.length) setModelsList(list);
      });
    }
  }, [modelDropOpen]);

  const handleModelDropdownKeyDown = (e) => {
    if (!modelDropOpen) return;
    if (e.key === "Escape") {
      e.preventDefault();
      setModelDropOpen(false);
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const buttons = Array.from(modelDropRef.current?.querySelectorAll('[role="option"]') || []);
      if (!buttons.length) return;
      const idx = buttons.indexOf(document.activeElement);
      const nextIdx = e.key === "ArrowDown"
        ? (idx + 1) % buttons.length
        : (idx - 1 + buttons.length) % buttons.length;
      buttons[nextIdx]?.focus();
    }
  };

  // -- Current model label -----------------------------------------
  const currentModelInfo = modelsList.find(m => m.id === selectedModel) ?? modelsList[0] ?? AUTO_MODEL_OPTION;

  const handleThinkingPillClick = (e, modelId) => {
    e.stopPropagation(); // don't close the dropdown or select model via outer button
    // If clicking on a different model's pill → select it first, then turn thinking ON
    if (modelId !== selectedModel) {
      setSelectedModel(modelId);
      setThinkingMode('on');
      return;
    }
    // Same model → cycle Auto → On → Off → Auto
    setThinkingMode(prev => prev === 'auto' ? 'on' : prev === 'on' ? 'off' : 'auto');
  };

  const thinkingLabel = thinkingMode === 'on' ? 'On'
    : thinkingMode === 'off' ? 'Off'
      : 'Auto';

  // ----------------------------------------------------------------
  return (
    <div
      className={`chat-page ${isDragActive ? "drag-active" : ""}`}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {/* --- Header ----------------------------------------------- */}
      <div className="chat-page-header">
        <div className="chat-header-left">
          <button className="btn btn-icon menu-toggle-btn" onClick={onToggleSidebar} title="Toggle Sidebar">
            <Menu size={18} />
          </button>
          <img
            src={isDarkMode ? "/LinkDok-logo.svg" : "/LinkDok-logo-day.svg"}
            alt="LinkDok"
            className="chat-logo"
          />
        </div>

        <div className="chat-header-actions">
          {messages.length > 0 && (
            <button className="clear-chat-btn btn btn-icon" onClick={handleClear} title="Clear chat">
              <Trash2 size={18} />
            </button>
          )}
          <button className="theme-toggle-btn btn btn-icon" onClick={onToggleTheme} title={isDarkMode ? "Light mode" : "Dark mode"}>
            {isDarkMode ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <button className="btn btn-icon" onClick={() => window.open('/help.html', '_blank')} title="Help & Documentation">
            <HelpCircle size={18} />
          </button>
        </div>
      </div>

      {/* --- Messages ---------------------------------------------- */}
      <div
        className="chat-messages"
        ref={chatMessagesRef}
        onScroll={handleMessagesScroll}
      >
        {isPreparingChat && (
          <div className="chat-preparing-banner">
            <span className="chat-preparing-spinner" aria-hidden="true" />
            <span className="chat-preparing-text">Preparing your chat — reading link content…</span>
          </div>
        )}

        {messages.length === 0 && (
          <div className="chat-welcome">
            <p className="chat-welcome-simple">
              {customApp ? `Ask ${customApp.name} anything.` : isPlayground ? "Ask anything." : "Ask anything about your links."}
            </p>
          </div>
        )}

        {messages.map((msg, idx) => (
          <div key={idx} className={`message ${msg.role}`}>
            <div className="message-content">
              {msg.role === "assistant" ? (
                <div className="assistant-message-wrapper">
                  <div className="markdown-content">
                    <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ code: CodeBlock }}>{msg.content}</ReactMarkdown>
                  </div>
                  {msg.metadata?.media && (
                    <div className="media-result-card">
                      {msg.metadata.media.type === "image" && msg.metadata.media.url ? (
                        <img
                          src={msg.metadata.media.url}
                          alt={msg.metadata.media.prompt}
                          className="media-result-img"
                        />
                      ) : (
                        <div className="media-skeleton-label" style={{ padding: "0.75rem" }}>
                          Image cleared from browser storage cache
                        </div>
                      )}
                      <div className="media-result-footer">
                        <span className="media-result-meta">
                          {msg.metadata.media.type.toUpperCase()}
                          {msg.metadata.media.model ? ` • ${msg.metadata.media.model.split("/").pop()}` : ""}
                        </span>
                        {msg.metadata.media.url && (
                          <a
                            href={msg.metadata.media.url}
                            download={`linkdok-${msg.metadata.media.type}.png`}
                            className="media-download-btn"
                          >
                            <Download size={13} />
                            <span>Download</span>
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                  {msg.metadata?.modelUsed && (
                    <div className="message-meta">
                      <span
                        className="meta-model"
                        title={[
                          msg.metadata.routedTier ? `Tier: ${msg.metadata.routedTier}` : null,
                          msg.metadata.ttftMs ? `TTFT: ${msg.metadata.ttftMs}ms` : null,
                          msg.metadata.hedged ? "Hedged race winner" : null,
                        ].filter(Boolean).join(" • ")}
                      >
                        answered by{" "}
                        {msg.metadata.modelLabel ||
                          modelsList.find(m => m.id === msg.metadata.modelUsed)?.label ||
                          msg.metadata.modelUsed.replace("openrouter:", "").split("/").pop()}
                      </span>
                      {msg.metadata.intent && <span className="meta-intent">{msg.metadata.intent}</span>}
                    </div>
                  )}
                  {msg.metadata?.error && (msg.metadata?.retryQuestion || msg.metadata?.mediaRetry) && (
                    <div className="message-error-actions">
                      <button
                        type="button"
                        className="retry-msg-btn"
                        onClick={() => handleRetryMessage(idx)}
                        disabled={isLoading}
                      >
                        <RotateCcw size={13} />
                        <span>Retry</span>
                      </button>
                    </div>
                  )}
                  {msg.metadata?.webSources?.length > 0 && (
                    <div className="web-sources" aria-label="Web sources used for this response">
                      <div className="web-sources-header">
                        <span className="web-sources-icon"><Globe2 size={14} /></span>
                        <span className="web-sources-title">Web research</span>
                        <span className="web-sources-count">{msg.metadata.webSources.length} sources</span>
                      </div>
                      <div className="web-sources-grid">
                        {msg.metadata.webSources.map((source, sourceIndex) => (
                          <a className="web-source-card" key={`${source.url}-${sourceIndex}`} href={source.url} target="_blank" rel="noreferrer" title={`Open ${source.title}`}>
                            <span className="web-source-number">{sourceIndex + 1}</span>
                            <span className="web-source-copy">
                              <span className="web-source-name">{source.title}</span>
                              <span className="web-source-domain">{sourceDomain(source.url)}</span>
                            </span>
                            <ExternalLink className="web-source-external" size={13} />
                          </a>
                        ))}
                      </div>
                    </div>
                  )}
                  <button className="message-action-btn copy-btn" onClick={() => handleCopy(msg.content, idx)} title="Copy">
                    {copiedIndex === idx ? <Check size={15} /> : <Copy size={15} />}
                  </button>
                </div>
              ) : editingIndex === idx ? (
                <div className="edit-message-container">
                  <textarea
                    value={editingText}
                    onChange={e => setEditingText(e.target.value)}
                    className="edit-message-input"
                    autoFocus
                  />
                  <div className="edit-message-actions">
                    <button className="edit-action-btn save-btn" onClick={() => handleSaveEdit(idx)}><Check size={16} /></button>
                    <button className="edit-action-btn cancel-btn" onClick={() => { setEditingIndex(null); setEditingText(""); }}><X size={16} /></button>
                  </div>
                </div>
              ) : (
                <div className="user-message-wrapper">
                  {/* Image attachments in user message */}
                  {msg.attachments?.filter(a => a.type === "image").map((a, ai) => (
                    <img key={ai} src={a.preview || a.data} alt={a.name} className="message-attachment-img" />
                  ))}
                  {/* Text file badges */}
                  {msg.attachments?.filter(a => a.type === "text").map((a, ai) => (
                    <div key={ai} className="message-attachment-badge">?? {a.name}</div>
                  ))}
                  {msg.content && <p>{msg.content}</p>}
                </div>
              )}
            </div>
            {msg.role === "user" && editingIndex !== idx && (
              <div className="user-message-actions">
                <button
                  type="button"
                  className="message-action-btn copy-btn"
                  onClick={() => handleCopy(msg.content, `user-${idx}`)}
                  title="Copy"
                >
                  {copiedIndex === `user-${idx}` ? <Check size={14} /> : <Copy size={14} />}
                </button>
                <button
                  type="button"
                  className="message-action-btn edit-btn"
                  onClick={() => { setEditingIndex(idx); setEditingText(msg.content); }}
                  title="Edit"
                >
                  <Edit2 size={14} />
                </button>
              </div>
            )}
          </div>
        ))}

        {/* -- Live media generation skeleton -- */}
        {mediaProgress && (
          <div className="message assistant">
            <div className="message-content">
              {mediaProgress.type === "image" ? (
                <ImageGenerationLoader
                  text="Loading"
                  prompt={mediaProgress.prompt}
                  cellSize={3}
                  gap={1}
                  bandHeight={48}
                  waveAmplitude={10}
                  overlayOpacity={0.2}
                />
              ) : (
                <div className="media-skeleton-card">
                  <div className="media-skeleton-shimmer" />
                  <div className="media-skeleton-label">
                    Generating {mediaProgress.type} ({mediaProgress.status})…
                  </div>
                </div>
              )}
            </div>
          </div>
        )}

        {/* -- Live streaming message -- */}
        {isStreaming && (
          <div className="message assistant streaming-message">
            <div className="message-content">
              <div className="assistant-message-wrapper">

                {/* Agentic tool activity indicator */}
                {activeToolStatus?.status === "running" && activeToolStatus.tool === "generate_image" && !streamingContent && (
                  <ImageGenerationLoader cellSize={3} gap={1} waveAmplitude={9} overlayOpacity={0.16} />
                )}
                {activeToolStatus?.status === "running" && activeToolStatus.tool !== "generate_image" && !streamingContent && (
                  <div className="thinking-bubble">
                    <div className="thinking-bubble-header">
                      <div className="thinking-orbs mini"><span /><span /><span /></div>
                      <span>
                        {activeToolStatus.tool === "web_search"
                          ? "Searching the web…"
                          : activeToolStatus.tool === "extract_url"
                            ? "Reading webpage…"
                            : "Using LinkDok tool…"}
                      </span>
                    </div>
                    {activeToolStatus.thought && (
                      <div className="thinking-bubble-body">{activeToolStatus.thought}</div>
                    )}
                  </div>
                )}

                {/* Thinking bubble — shown while model is in reasoning phase */}
                {thinkingContent && !streamingContent && (
                  <div className="thinking-bubble">
                    <div className="thinking-bubble-header">
                      <div className="thinking-orbs mini"><span /><span /><span /></div>
                      <span>Thinking…</span>
                    </div>
                    <div className="thinking-bubble-body">
                      {thinkingContent.slice(-800)}
                    </div>
                  </div>
                )}

                <div className="markdown-content">
                  {streamingContent
                    ? <ReactMarkdown remarkPlugins={[remarkGfm]} components={{ code: CodeBlock }}>{streamingContent}</ReactMarkdown>
                    : !thinkingContent && (
                      <div className="ai-thinking-indicator">
                        <div className="thinking-orbs">
                          <span /><span /><span />
                        </div>
                        <div className="thinking-text">
                          <span className="thinking-label">
                            {thinkingMode === 'on' || (thinkingMode === 'auto' && currentModelInfo.supportsThinking)
                              ? 'Thinking…'
                              : 'Generating…'}
                          </span>
                          <span className="thinking-model">{currentModelInfo.label}</span>
                        </div>
                      </div>
                    )
                  }
                </div>
                {streamingContent && <span className="streaming-cursor">▋</span>}
              </div>
            </div>
          </div>
        )}

        <div ref={messagesEndRef} />
      </div>

      {/* Scroll-to-bottom FAB — shown when streaming and user has scrolled up */}
      {isStreaming && isUserScrolledUp && (
        <button
          className="scroll-to-bottom-btn"
          onClick={() => scrollToBottom(true)}
          title="Jump to latest response"
        >
          <ChevronDown size={18} />
        </button>
      )}

      {/* --- Input area -------------------------------------------- */}
      <div className="chat-input-container">
        {isDragActive && (
          <div className="drag-drop-overlay">
            <div className="drag-drop-overlay-content">
              Drop files here to attach
            </div>
          </div>
        )}

        {/* Attachment previews */}
        {attachments.length > 0 && (
          <div className="attachment-preview-area">
            {attachments.map((a, i) => (
              <div key={i} className="attachment-chip">
                {a.type === "image"
                  ? <img src={a.preview} alt={a.name} className="attachment-thumb" />
                  : <Image size={16} className="attachment-file-icon" />
                }
                <span className="attachment-name">{a.name}</span>
                <button className="attachment-remove" onClick={() => removeAttachment(i)} title="Remove">
                  <X size={12} />
                </button>
              </div>
            ))}
          </div>
        )}

        {attachError && <div className="attach-error">{attachError}</div>}
        {voiceError && <div className="attach-error">{voiceError}</div>}
        {voiceInterim && <div className="voice-interim">Listening: {voiceInterim}</div>}
        {rateLimitMsg && (
          <div className="rate-limit-banner">
            <span>⏳ {rateLimitMsg}</span>
          </div>
        )}

        {pendingMediaConfirm && (
          <div className="media-confirm-banner" role="dialog" aria-label="Confirm media generation">
            <span className="media-confirm-text">
              Generate <strong>{pendingMediaConfirm.type}</strong> or send as normal chat?
            </span>
            <div className="media-confirm-actions">
              <button
                type="button"
                className="media-confirm-btn primary"
                onClick={async () => {
                  const item = pendingMediaConfirm;
                  setPendingMediaConfirm(null);
                  setInput("");
                  const userMsg = { role: "user", content: item.originalText };
                  const newMessages = [...messages, userMsg];
                  onUpdateMessages(newMessages);
                  await runMediaGeneration({ type: item.type, prompt: item.prompt, baseMessages: newMessages });
                }}
              >
                Generate {pendingMediaConfirm.type}
              </button>
              <button
                type="button"
                className="media-confirm-btn"
                onClick={async () => {
                  const item = pendingMediaConfirm;
                  setPendingMediaConfirm(null);
                  setInput("");
                  const userMsg = { role: "user", content: item.originalText };
                  const newMessages = [...messages, userMsg];
                  onUpdateMessages(newMessages);
                  try {
                    const assistantMsg = await sendMessage(item.originalText, messages, []);
                    onUpdateMessages([...newMessages, assistantMsg]);
                  } catch (err) {
                    onUpdateMessages([...newMessages, { role: "assistant", content: err?.message || "Failed to answer.", metadata: { error: true, retryQuestion: item.originalText } }]);
                  }
                }}
              >
                Just Chat
              </button>
              <button
                type="button"
                className="media-confirm-dismiss"
                onClick={() => setPendingMediaConfirm(null)}
                aria-label="Cancel"
              >
                <X size={14} />
              </button>
            </div>
          </div>
        )}

        <form onSubmit={handleSubmit} className="chat-input-form">
          {slashMenuOpen && (
            <div className="slash-popover" role="listbox" aria-label="Media slash commands">
              {filteredSlashCommands.map((cmd, idx) => (
                <button
                  type="button"
                  role="option"
                  aria-selected={idx === slashIndex}
                  key={cmd.command}
                  className={`slash-popover-item ${idx === slashIndex ? "active" : ""}`}
                  onClick={() => applySlashCommand(cmd)}
                >
                  <span className="slash-cmd-badge">{cmd.command}</span>
                  <span className="slash-cmd-info">
                    <span className="slash-cmd-label">{cmd.label}</span>
                    <span className="slash-cmd-desc">{cmd.description}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {/* Hidden file input */}
          <input
            ref={fileInputRef}
            type="file"
            accept={isImageMode ? "image/*" : "image/*,.pdf,.txt,.md,.csv,.json,.js,.ts,.jsx,.tsx,.py,.html,.css,.xml"}
            multiple
            disabled={attachmentsDisabled}
            style={{ display: "none" }}
            onChange={handleFileSelect}
          />

          <textarea
            ref={textareaRef}
            value={input}
            onChange={e => {
              setInput(e.target.value);
            }}
            onKeyDown={handleKeyDown}
            onPaste={handleInputPaste}
            placeholder="Ask anything…"
            rows={1}
            className="chat-input"
            disabled={isLoading}
          />

          <div className="composer-bottom">
            <div className="composer-tools">
              <button
                type="button"
                className="attach-btn"
                disabled={attachmentsDisabled}
                title={attachmentsDisabled ? "Attachments disabled during image generation" : "Attach file or image"}
                onClick={() => fileInputRef.current?.click()}
              >
                <Paperclip size={18} />
              </button>
              <div className="media-chips-bar" aria-label="Media generation shortcuts">
                <button type="button" className="media-chip-btn" onClick={() => applySlashCommand(SLASH_MEDIA_COMMANDS[0])} title="Generate image (/image)">
                  <Image size={13} />
                  <span>Image</span>
                </button>
              </div>
              {/^\/image\b/i.test(input.trim()) && (() => {
                const imgList = mediaModels.image || FALLBACK_MEDIA_MODELS.image;
                const currentImgModel = imgList.find(im => im.id === selectedImageModel) ?? imgList[0];
                const currentAspect = ASPECT_RATIOS.find(ar => ar.id === selectedAspectRatio) ?? ASPECT_RATIOS[0];
                return (
                  <>
                    <div className="model-selector-wrap" ref={imageModelDropRef}>
                      <button
                        type="button"
                        className="model-selector-btn"
                        onClick={() => { setImageModelDropOpen(o => !o); setAspectDropOpen(false); }}
                        aria-expanded={imageModelDropOpen}
                        aria-haspopup="listbox"
                        title="Choose Image model"
                      >
                        <span className="model-selector-badge media-picker-badge">
                          <Image size={12} />
                        </span>
                        <span className="model-selector-label">{currentImgModel.label}</span>
                        <ChevronDown size={13} className={`model-chevron ${imageModelDropOpen ? "open" : ""}`} />
                      </button>
                      {imageModelDropOpen && (
                        <div className="model-dropdown" role="listbox" aria-label="Image Models">
                          <div className="model-dropdown-header">Choose Image Model</div>
                          <div className="model-dropdown-scroll">
                            {imgList.map(im => {
                              const isSelected = im.id === selectedImageModel;
                              return (
                                <button
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  key={im.id}
                                  className={`model-option ${isSelected ? "active" : ""}`}
                                  onClick={() => { setSelectedImageModel(im.id); setImageModelDropOpen(false); }}
                                >
                                  <span className="model-opt-badge">
                                    <Image size={13} />
                                  </span>
                                  <span className="model-opt-info">
                                    <span className="model-opt-title-row">
                                      <span className="model-opt-label">{im.label}</span>
                                      <span className="model-latency-badge">{im.tag}</span>
                                    </span>
                                    <span className="model-opt-desc">{im.provider}</span>
                                  </span>
                                  {isSelected && <Check size={14} className="model-opt-check" />}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="model-selector-wrap" ref={aspectDropRef}>
                      <button
                        type="button"
                        className="model-selector-btn"
                        onClick={() => { setAspectDropOpen(o => !o); setImageModelDropOpen(false); }}
                        aria-expanded={aspectDropOpen}
                        aria-haspopup="listbox"
                        title="Choose Aspect Ratio"
                      >
                        <span className="model-selector-badge media-picker-badge aspect-ratio-pill">
                          {currentAspect.id === "auto" ? "✦" : currentAspect.id}
                        </span>
                        <span className="model-selector-label">{currentAspect.label}</span>
                        <ChevronDown size={13} className={`model-chevron ${aspectDropOpen ? "open" : ""}`} />
                      </button>
                      {aspectDropOpen && (
                        <div className="model-dropdown aspect-dropdown" role="listbox" aria-label="Aspect Ratios">
                          <div className="model-dropdown-header">Aspect Ratio</div>
                          <div className="model-dropdown-scroll">
                            {ASPECT_RATIOS.map(ar => {
                              const isSelected = ar.id === selectedAspectRatio;
                              return (
                                <button
                                  type="button"
                                  role="option"
                                  aria-selected={isSelected}
                                  key={ar.id}
                                  className={`model-option ${isSelected ? "active" : ""}`}
                                  onClick={() => { setSelectedAspectRatio(ar.id); setAspectDropOpen(false); }}
                                >
                                  <span className="model-opt-badge aspect-opt-badge">
                                    {ar.id === "auto" ? "✦" : ar.id}
                                  </span>
                                  <span className="model-opt-info">
                                    <span className="model-opt-label">{ar.label}</span>
                                    <span className="model-opt-desc">
                                      {ar.width && ar.height ? `${ar.width} × ${ar.height}` : "Smartly detects from prompt"}
                                    </span>
                                  </span>
                                  {isSelected && <Check size={14} className="model-opt-check" />}
                                </button>
                              );
                            })}
                          </div>
                        </div>
                      )}
                    </div>
                  </>
                );
              })()}
              {!isImageMode && (
              <div className="model-selector-wrap" ref={modelDropRef} onKeyDown={handleModelDropdownKeyDown}>
                <button
                  type="button"
                  className="model-selector-btn"
                  onClick={() => setModelDropOpen(o => !o)}
                  aria-expanded={modelDropOpen}
                  aria-haspopup="listbox"
                  title="Select AI model"
                >
                  <span
                    className="model-selector-badge"
                    style={{ background: `${currentModelInfo.color}22`, color: currentModelInfo.color, borderColor: `${currentModelInfo.color}44` }}
                  >
                    {currentModelInfo.icon
                      ? <img src={currentModelInfo.icon} alt="" className="model-provider-icon" />
                      : currentModelInfo.abbr}
                  </span>
                  <span className="model-selector-label">{currentModelInfo.label}</span>
                  <ChevronDown size={13} className={`model-chevron ${modelDropOpen ? "open" : ""}`} />
                </button>
                {modelDropOpen && (
                  <div className="model-dropdown" role="listbox" aria-label="AI Models">
                    <div className="model-dropdown-header">Choose AI Model ({Math.max(0, modelsList.length - 1)} live)</div>
                    <div className="model-dropdown-scroll">
                      {modelsList.map(m => {
                        const isSelected = m.id === selectedModel;
                        const isAuto = m.id === "auto";
                        const healthTone = getHealthTone(m.health);
                        const latencyText = !isAuto ? formatLatencyBadge(m.health) : null;
                        const caps = Array.isArray(m.capabilities) ? m.capabilities : [];
                        return (
                          <button
                            type="button"
                            role="option"
                            aria-selected={isSelected}
                            key={m.id}
                            className={`model-option ${isSelected ? "active" : ""}${healthTone === "down" ? " model-option-down" : ""}`}
                            onClick={() => { setSelectedModel(m.id); setModelDropOpen(false); }}
                          >
                            <span
                              className="model-opt-badge"
                              style={{ background: `${m.color}22`, color: m.color, borderColor: `${m.color}44` }}
                            >
                              {m.icon
                                ? <img src={m.icon} alt="" className="model-provider-icon" />
                                : m.abbr}
                              {!isAuto && (
                                <span
                                  className={`model-health-dot health-${healthTone}`}
                                  title={`Status: ${healthTone}${m.health?.score != null ? ` (${m.health.score}/100)` : ""}`}
                                />
                              )}
                            </span>
                            <span className="model-opt-info">
                              <span className="model-opt-title-row">
                                <span className="model-opt-label">{m.label}</span>
                                {!isAuto && (
                                  <span className="model-opt-badges">
                                    {caps.includes("vision") && <span className="model-cap-icon" title="Vision"><Eye size={11} /></span>}
                                    {caps.includes("reasoning") && <span className="model-cap-icon" title="Reasoning"><Brain size={11} /></span>}
                                    {caps.includes("coding") && <span className="model-cap-icon" title="Coding"><Code2 size={11} /></span>}
                                    {caps.includes("longContext") && <span className="model-cap-icon" title="Long context"><FileText size={11} /></span>}
                                    {latencyText && <span className="model-latency-badge">{latencyText}</span>}
                                  </span>
                                )}
                              </span>
                              <span className="model-opt-desc">{m.description}</span>
                            </span>
                            {m.supportsThinking && (
                              <span
                                role="button"
                                className={`model-think-pill${isSelected
                                    ? thinkingMode === 'on' ? ' think-pill-on'
                                      : thinkingMode === 'off' ? ' think-pill-off'
                                        : ' think-pill-auto'
                                    : ' think-pill-idle'
                                  }`}
                                title={
                                  isSelected
                                    ? thinkingMode === 'on' ? 'Thinking ON — click to set Auto'
                                      : thinkingMode === 'off' ? 'Thinking OFF — click to set Auto'
                                        : 'Thinking Auto — click to turn ON'
                                    : 'Supports thinking — click to select & enable'
                                }
                                onClick={e => handleThinkingPillClick(e, m.id)}
                              >
                                <Sparkles size={10} />
                                {isSelected ? thinkingLabel : ''}
                              </span>
                            )}
                            {isSelected && <Check size={14} className="model-opt-check" />}
                          </button>
                        );
                      })}
                    </div>
                    <div className="model-dropdown-footer"><Sparkles size={9} /> = thinking mode toggle</div>
                  </div>
                )}
              </div>
              )}
            </div>

            <div className="composer-actions">
              <button
                type="button"
                className={`voice-btn ${isListening ? "listening" : ""}`}
                title={isListening ? "Stop voice input" : "Start voice input"}
                onClick={handleVoiceInput}
                disabled={isLoading || isStreaming}
              >
                {isListening ? <MicOff size={18} /> : <Mic size={18} />}
              </button>
              {(isStreaming || Boolean(mediaProgress)) ? (
                <button type="button" className="stop-btn" onClick={handleStop} title="Stop generation">
                  <Square size={16} fill="currentColor" />
                </button>
              ) : (
                <button type="submit" disabled={(!input.trim() && attachments.length === 0) || isLoading} className="send-btn" title="Send">
                  <Send size={18} />
                </button>
              )}
            </div>
          </div>
        </form>
        <p className="ai-disclaimer">AI can make mistakes. Please double-check important responses.</p>
      </div>
    </div>
  );
}

export default ChatPage;
