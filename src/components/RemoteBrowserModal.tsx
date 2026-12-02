import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  CornerDownLeft,
  Globe,
  MonitorPlay,
  Send,
  X,
} from "lucide-react";
import { type AdminProvider, wmadapterClient } from "../api/wmadapterClient";

interface RemoteBrowserModalProps {
  provider: AdminProvider;
  onClose: () => void;
  onSessionSaved: () => Promise<void>;
}

interface IncomingFrame {
  type: string;
  driverMode?: "playwright" | "simulated";
  mime?: string;
  dataBase64?: string;
  width?: number;
  height?: number;
  url?: string;
  title?: string;
  challengeCleared?: boolean;
  message?: string;
  route?: "proxy" | "direct";
}

export const RemoteBrowserModal: React.FC<RemoteBrowserModalProps> = ({
  provider,
  onClose,
  onSessionSaved,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const wsRef = useRef<WebSocket | null>(null);

  const [wsState, setWsState] = useState<"connecting" | "connected" | "closed">("connecting");
  const [driverMode, setDriverMode] = useState<string>("connecting");
  const [urlInput, setUrlInput] = useState<string>(provider.loginUrl || "https://chat.deepseek.com/");
  const [frameSize, setFrameSize] = useState<{ w: number; h: number }>({ w: 960, h: 560 });
  const [challengeCleared, setChallengeCleared] = useState(false);
  const [statusNote, setStatusNote] = useState<string>("Opening remote browser viewport stream...");
  const [typeInput, setTypeInput] = useState("");
  const [saving, setSaving] = useState(false);
  const [route, setRoute] = useState<IncomingFrame["route"]>();

  useEffect(() => {
    const wsUrl = wmadapterClient.getBrowserAuthWsUrl(provider.id);
    const ws = new WebSocket(wsUrl);
    wsRef.current = ws;
    let lastFrameUrl: string | undefined;

    ws.onopen = () => {
      setWsState("connected");
    };

    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(String(evt.data)) as IncomingFrame;
        if (msg.type === "frame" && msg.dataBase64 && msg.mime) {
          if (msg.driverMode) setDriverMode(msg.driverMode);
          if (msg.url && msg.url !== lastFrameUrl) {
            lastFrameUrl = msg.url;
            if (msg.url !== "about:blank") setUrlInput(msg.url);
          }
          if (typeof msg.challengeCleared === "boolean") setChallengeCleared(msg.challengeCleared);
          if (msg.message) setStatusNote(msg.message);
          if (msg.width && msg.height) setFrameSize({ w: msg.width, h: msg.height });

          const img = new Image();
          img.onload = () => {
            const canvas = canvasRef.current;
            if (!canvas) return;
            const ctx = canvas.getContext("2d");
            if (!ctx) return;
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          };
          img.src = `data:${msg.mime};base64,${msg.dataBase64}`;
        } else if (msg.type === "ready") {
          setRoute(msg.route);
          setStatusNote(msg.message ?? "Browser ready.");
        } else if (msg.type === "saved") {
          setSaving(false);
          void onSessionSaved().then(() => onClose());
        } else if (msg.type === "error" && msg.message) {
          setStatusNote(msg.message);
          setSaving(false);
        }
      } catch {
        // ignore malformed frame
      }
    };

    ws.onclose = () => {
      setWsState("closed");
    };

    return () => {
      ws.onopen = ws.onmessage = ws.onclose = null;
      ws.close();
    };
  }, [onClose, onSessionSaved, provider.id]);

  const sendWs = (payload: Record<string, unknown>) => {
    if (route && wsRef.current?.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    }
  };

  const handleCanvasClick = (e: React.MouseEvent<HTMLCanvasElement>) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / Math.max(1, rect.width);
    const scaleY = canvas.height / Math.max(1, rect.height);
    const x = Math.round((e.clientX - rect.left) * scaleX);
    const y = Math.round((e.clientY - rect.top) * scaleY);
    sendWs({ type: "click", x, y });
  };

  const handleWheel = (e: React.WheelEvent<HTMLCanvasElement>) => {
    sendWs({ type: "scroll", deltaY: e.deltaY });
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLCanvasElement>) => {
    if (["Enter", "Backspace", "Tab", "Escape"].includes(e.key)) {
      e.preventDefault();
      sendWs({ type: "key", key: e.key });
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey) {
      sendWs({ type: "type", text: e.key });
    }
  };

  const handleSendText = (e: React.FormEvent) => {
    e.preventDefault();
    if (!typeInput) return;
    sendWs({ type: "type", text: typeInput });
    setTypeInput("");
  };

  const handleNavigate = (e: React.FormEvent) => {
    e.preventDefault();
    if (!urlInput.trim()) return;
    sendWs({ type: "navigate", url: urlInput.trim() });
  };

  const handleConfirmSave = () => {
    setSaving(true);
    sendWs({ type: "finish" });
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 p-3 sm:p-6">
      <div className="w-full max-w-5xl rounded-lg border border-slate-700 bg-[#0F172A] shadow-2xl flex flex-col max-h-[94dvh] overflow-y-auto">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <MonitorPlay className="h-4 w-4 text-cyan-400" />
            <div>
              <h3 className="text-sm font-semibold text-slate-100">
                Sign in to {provider.name}
              </h3>
              <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-slate-400">
                <span>
                  {wsState === "connected" ? "Connected" : wsState === "closed" ? "Disconnected" : "Connecting…"}
                </span>
                <span>·</span>
                <span className={driverMode === "simulated" ? "text-amber-300" : "text-emerald-300"}>
                  {driverMode === "simulated"
                    ? "Demo browser"
                    : driverMode === "playwright" ? "Live provider page" : "Waiting for browser"}
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={onClose}
            aria-label="Close sign-in"
            className="rounded p-1.5 text-slate-400 hover:bg-slate-800 hover:text-slate-100 cursor-pointer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <p className="px-4 py-2 text-sm text-slate-300">
          {driverMode === "simulated"
            ? "This demo cannot sign in to your provider account."
            : "Click inside the preview to sign in and complete any verification. Once the provider chat opens, save the session."}
        </p>

        {/* Address Bar & Quick Controls */}
        <div className="flex flex-wrap items-center gap-2 border-b border-slate-800 bg-[#0B101B] px-4 py-2.5">
          <form onSubmit={handleNavigate} className="flex w-full items-center gap-2 sm:flex-1 sm:min-w-56">
            <Globe className="h-3.5 w-3.5 text-slate-400 shrink-0" />
            <input
              type="text"
              aria-label="Browser address"
              value={urlInput}
              onChange={(e) => setUrlInput(e.target.value)}
              className="min-w-0 flex-1 rounded border border-slate-700 bg-[#111827] px-2.5 py-1 font-mono text-xs text-slate-200 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              Go
            </button>
          </form>

          <form onSubmit={handleSendText} className="flex w-full min-w-0 items-center gap-1.5 sm:w-auto">
            <input
              type="text"
              value={typeInput}
              onChange={(e) => setTypeInput(e.target.value)}
              aria-label="Text for focused field"
              placeholder="Text for focused field"
              className="min-w-0 flex-1 rounded sm:w-44 border border-slate-700 bg-[#111827] px-2.5 py-1 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
            />
            <button
              type="submit"
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2.5 py-1 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              <Send className="h-3 w-3" />
              Type
            </button>
            <button
              type="button"
              disabled={!route || wsState !== "connected"}
              onClick={() => sendWs({ type: "key", key: "Enter" })}
              title="Send Enter key"
              className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-slate-200 hover:bg-slate-700 cursor-pointer"
            >
              <CornerDownLeft className="h-3 w-3" />
              Enter
            </button>
          </form>
        </div>

        {/* Interactive Canvas Viewport */}
        <div className="min-h-0 overflow-auto bg-[#06080D] p-3 flex items-center justify-center">
          <canvas
            ref={canvasRef}
            width={frameSize.w}
            height={frameSize.h}
            tabIndex={0}
            onClick={handleCanvasClick}
            onWheel={handleWheel}
            onKeyDown={handleKeyDown}
            className="max-w-full max-h-[58vh] rounded border border-slate-700 cursor-crosshair focus:border-blue-500 focus:outline-none"
          />
        </div>

        {/* Footer */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-t border-slate-800 px-5 py-3.5 text-xs">
          <div className="text-slate-300">
            <span className="font-mono text-slate-400">Status:</span> {driverMode === "playwright" && route && (route === "proxy" ? "Provider proxy · " : "Direct connection · ")}{statusNote}
          </div>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded border border-slate-700 bg-slate-900 px-3.5 py-1.5 text-xs text-slate-300 hover:bg-slate-800 cursor-pointer"
            >
              Cancel
            </button>
            <button
              type="button"
              disabled={saving || wsState !== "connected" || !route || driverMode === "connecting"}
              onClick={handleConfirmSave}
              className={`inline-flex items-center gap-1.5 rounded px-4 py-1.5 text-xs font-semibold text-white cursor-pointer ${
                challengeCleared
                  ? "bg-emerald-600 hover:bg-emerald-500"
                  : "bg-blue-600 hover:bg-blue-500"
              }`}
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              {saving ? "Saving…" : driverMode === "simulated" ? "Finish demo" : "Save session"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};
