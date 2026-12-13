import React, { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  Lock,
  Monitor,
  Send,
  ShieldAlert,
  ShieldCheck,
} from "lucide-react";
import { type PublicChallengeInfo, wmadapterClient } from "../api/wmadapterClient";

interface ChallengeVerifyPageProps {
  token: string;
}

export const ChallengeVerifyPage: React.FC<ChallengeVerifyPageProps> = ({ token }) => {
  const [info, setInfo] = useState<PublicChallengeInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [remainingSeconds, setRemainingSeconds] = useState<number>(0);

  const [pin, setPin] = useState("");
  const [simSolved, setSimSolved] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [resolvedMessage, setResolvedMessage] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Remote browser viewport (Playwright mode)
  const [frameSrc, setFrameSrc] = useState<string | null>(null);
  const [frameDims, setFrameDims] = useState<{ width: number; height: number }>({
    width: 1024,
    height: 640,
  });
  const [wsConnected, setWsConnected] = useState(false);
  const [typeBuffer, setTypeBuffer] = useState("");
  const wsRef = useRef<WebSocket | null>(null);

  useEffect(() => {
    let active = true;
    setLoading(true);
    setLoadError(null);
    wmadapterClient
      .getChallengeInfo(token)
      .then((res) => {
        if (!active) return;
        setInfo(res.challenge);
        setRemainingSeconds(res.challenge.expiresInSeconds);
        if (res.challenge.status === "resolved") {
          setResolvedMessage("This challenge has already been verified and resumed.");
        }
      })
      .catch((err) => {
        if (!active) return;
        setLoadError(err instanceof Error ? err.message : "Invalid or expired challenge link");
      })
      .finally(() => {
        if (active) setLoading(false);
      });

    return () => {
      active = false;
    };
  }, [token]);

  useEffect(() => {
    if (!info || info.status !== "pending") return;
    const timer = window.setInterval(() => {
      setRemainingSeconds((prev) => Math.max(0, prev - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [info]);

  // Connect scoped remote browser stream only when Playwright live browser is active
  useEffect(() => {
    if (!info || info.status !== "pending" || info.driverMode !== "playwright") return;

    const ws = new WebSocket(wmadapterClient.getChallengeWsUrl(token));
    wsRef.current = ws;

    ws.onopen = () => setWsConnected(true);
    ws.onclose = () => setWsConnected(false);
    ws.onerror = () => setActionError("Failed to connect to live browser stream");
    ws.onmessage = (ev) => {
      try {
        const msg = JSON.parse(String(ev.data)) as {
          type: string;
          mime?: string;
          mimeType?: string;
          dataBase64?: string;
          data?: string;
          width?: number;
          height?: number;
          message?: string;
        };
        const rawData = msg.dataBase64 || msg.data;
        const rawMime = msg.mime || msg.mimeType || "image/jpeg";
        if (msg.type === "frame" && rawData) {
          setFrameSrc(`data:${rawMime};base64,${rawData}`);
          if (msg.width && msg.height) {
            setFrameDims({ width: msg.width, height: msg.height });
          }
        } else if (msg.type === "saved") {
          setResolvedMessage(
            info.purpose === "cookie_validation"
              ? `Cookies validated on ${info.providerName}. Nothing was saved. Return to the Providers page.`
              : `Session verified on ${info.providerName}. Your request is resuming automatically.`,
          );
          setInfo((prev) => (prev ? { ...prev, status: "resolved" } : prev));
        } else if (msg.type === "error" && msg.message) {
          setActionError(msg.message);
          setSubmitting(false);
        }
      } catch {
        // ignore malformed frame
      }
    };

    return () => {
      ws.close();
      wsRef.current = null;
    };
  }, [info, token]);

  const sendWs = (payload: Record<string, unknown>) => {
    if (wsRef.current && wsRef.current.readyState === WebSocket.OPEN) {
      wsRef.current.send(JSON.stringify(payload));
    }
  };

  const pointerStart = useRef<{ x: number; y: number } | null>(null);
  const viewportPoint = (e: React.PointerEvent<HTMLImageElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return {
      x: Math.round(((e.clientX - rect.left) / rect.width) * frameDims.width),
      y: Math.round(((e.clientY - rect.top) / rect.height) * frameDims.height),
    };
  };

  const handleViewportPointerUp = (e: React.PointerEvent<HTMLImageElement>) => {
    const start = pointerStart.current;
    pointerStart.current = null;
    if (!start) return;
    const { x, y } = viewportPoint(e);
    if (Math.hypot(x - start.x, y - start.y) > 4) {
      sendWs({ type: "drag", fromX: start.x, fromY: start.y, x, y });
    } else {
      sendWs({ type: "click", x, y });
    }
  };

  const handleViewportWheel = (e: React.WheelEvent<HTMLImageElement>) => {
    sendWs({ type: "scroll", deltaY: e.deltaY });
  };

  const handleSendText = (e: React.FormEvent) => {
    e.preventDefault();
    if (!typeBuffer.trim()) return;
    sendWs({ type: "type", text: typeBuffer });
    setTypeBuffer("");
  };

  const handleVerifyAndResume = async () => {
    if (!info) return;
    setActionError(null);
    if (info.pinRequired && !pin.trim()) {
      setActionError("Enter the verification PIN configured in WMAdapter Settings.");
      return;
    }
    if (info.driverMode === "simulated" && !simSolved) {
      setActionError("Please complete the human verification checkbox below before resuming.");
      return;
    }

    setSubmitting(true);
    try {
      if (info.driverMode === "playwright" && wsRef.current?.readyState === WebSocket.OPEN) {
        sendWs({ type: "finish", pin: pin.trim() || undefined });
        return;
      }
      if (info.purpose === "cookie_validation" && info.driverMode === "playwright") {
        setActionError("Live browser disconnected. Reload this page to finish cookie validation.");
        return;
      }
      const res = await wmadapterClient.verifyChallengeToken(token, pin);
      setResolvedMessage(res.message);
      setInfo((prev) => (prev ? { ...prev, status: "resolved" } : prev));
    } catch (err) {
      setActionError(err instanceof Error ? err.message : "Verification failed");
    } finally {
      setSubmitting(false);
    }
  };

  const mins = Math.floor(remainingSeconds / 60);
  const secs = remainingSeconds % 60;

  return (
    <div className="min-h-screen bg-[#080B12] text-slate-100 flex items-center justify-center p-4 sm:p-8">
      <div className="w-full max-w-2xl rounded-lg border border-slate-800 bg-[#111827] shadow-2xl overflow-hidden">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 bg-[#0B101B] px-5 py-4">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-amber-500/40 bg-amber-500/15 text-amber-300">
              <ShieldAlert className="h-4 w-4" />
            </div>
            <div>
              <h1 className="text-sm font-semibold text-slate-100">
                WMAdapter Human Challenge Verification
              </h1>
              <p className="text-xs text-slate-400">
                Scoped one-time verification session · Admin credentials isolated
              </p>
            </div>
          </div>

          {info && info.status === "pending" && (
            <div className="inline-flex items-center gap-1.5 font-mono text-xs text-amber-300 tabular-nums">
              <Clock className="h-3.5 w-3.5" />
              Expires in {mins}m {String(secs).padStart(2, "0")}s
            </div>
          )}
        </div>

        <div className="p-5 sm:p-6 space-y-5">
          {loading && (
            <div className="py-10 text-center font-mono text-xs text-slate-400">
              Validating one-time challenge token...
            </div>
          )}

          {loadError && (
            <div className="rounded-md border border-rose-500/40 bg-rose-950/35 p-4 space-y-2">
              <div className="flex items-center gap-2 text-sm font-semibold text-rose-200">
                <AlertTriangle className="h-4 w-4 text-rose-400" />
                Verification Link Unavailable
              </div>
              <p className="text-xs text-rose-200/90">{loadError}</p>
            </div>
          )}

          {!loading && info && resolvedMessage && (
            <div className="rounded-md border border-emerald-500/40 bg-emerald-950/30 p-5 space-y-3">
              <div className="flex items-center gap-2 text-sm font-semibold text-emerald-300">
                <CheckCircle2 className="h-5 w-5 text-emerald-400" />
                Challenge Cleared &amp; Stream Resumed
              </div>
              <p className="text-xs text-slate-200 leading-relaxed">{resolvedMessage}</p>
              <p className="font-mono text-[11px] text-slate-400">
                You can close this tab now and return to your coding agent terminal.
              </p>
            </div>
          )}

          {!loading && info && !resolvedMessage && info.status !== "pending" && (
            <div className="rounded-md border border-amber-500/40 bg-amber-950/30 p-4 text-xs text-amber-200">
              This verification link is <span className="font-mono font-semibold">{info.status}</span> and can no longer be used.
            </div>
          )}

          {!loading && info && info.status === "pending" && !resolvedMessage && (
            <>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3 rounded-md border border-slate-800 bg-[#0B101B] p-3.5 text-xs">
                <div>
                  <div className="text-[11px] text-slate-400">Provider</div>
                  <div className="mt-0.5 font-semibold text-slate-100">{info.providerName}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-400">Detected Trigger</div>
                  <div className="mt-0.5 font-mono text-amber-300">{info.challengeType}</div>
                </div>
                <div>
                  <div className="text-[11px] text-slate-400">Driver Mode</div>
                  <div className="mt-0.5 font-mono text-cyan-300">
                    {info.driverMode === "playwright" ? "Live Remote Browser" : "Sandbox Simulation"}
                  </div>
                </div>
              </div>

              {info.driverMode === "playwright" ? (
                <div className="space-y-3">
                  <div className="flex items-center justify-between text-xs text-slate-400">
                    <span className="inline-flex items-center gap-1.5 text-slate-200 font-medium">
                      <Monitor className="h-3.5 w-3.5 text-cyan-400" />
                      Remote Browser Viewport ({wsConnected ? "Live CDP" : "Connecting..."})
                    </span>
                    <span className="font-mono text-[11px]">Click, drag, or scroll inside frame</span>
                  </div>

                  <div className="overflow-hidden rounded-md border border-slate-800 bg-[#070A10]">
                    {frameSrc ? (
                      <img
                        src={frameSrc}
                        alt="Remote challenge verification viewport"
                        draggable={false}
                        onPointerDown={(event) => {
                          if (!event.isPrimary || event.button !== 0) return;
                          event.currentTarget.setPointerCapture(event.pointerId);
                          pointerStart.current = viewportPoint(event);
                        }}
                        onPointerUp={handleViewportPointerUp}
                        onPointerCancel={() => { pointerStart.current = null; }}
                        onWheel={handleViewportWheel}
                        className="w-full h-auto cursor-crosshair select-none touch-none"
                      />
                    ) : (
                      <div className="h-[320px] flex items-center justify-center font-mono text-xs text-slate-500">
                        Streaming browser frame...
                      </div>
                    )}
                  </div>

                  <form onSubmit={handleSendText} className="flex gap-2">
                    <input
                      type="text"
                      value={typeBuffer}
                      onChange={(e) => setTypeBuffer(e.target.value)}
                      placeholder="Type text into focused field..."
                      className="flex-1 rounded border border-slate-700 bg-[#0B101B] px-3 py-1.5 text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-xs text-slate-200 hover:bg-slate-800 whitespace-nowrap shrink-0 cursor-pointer"
                    >
                      <Send className="h-3 w-3" />
                      Send Text
                    </button>
                  </form>
                </div>
              ) : (
                <div className="rounded-md border border-slate-800 bg-[#0B101B] p-5 space-y-4">
                  <div className="text-xs text-slate-300 leading-relaxed">
                    Browser automation binaries are absent in this preview sandbox. Complete the interactive Cloudflare / Captcha verification widget below to simulate clearing the session and watch your held SSE stream resume automatically.
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setSimSolved(true);
                      setActionError(null);
                    }}
                    className={`w-full flex items-center justify-between rounded-md border px-4 py-3.5 text-left transition-colors cursor-pointer ${
                      simSolved
                        ? "border-emerald-500/50 bg-emerald-500/10 text-emerald-200"
                        : "border-slate-700 bg-[#111827] text-slate-200 hover:border-blue-500/50"
                    }`}
                  >
                    <div className="flex items-center gap-3">
                      <div
                        className={`flex h-5 w-5 items-center justify-center rounded border ${
                          simSolved
                            ? "border-emerald-400 bg-emerald-500 text-slate-950"
                            : "border-slate-500 bg-[#080B12]"
                        }`}
                      >
                        {simSolved && <CheckCircle2 className="h-3.5 w-3.5" />}
                      </div>
                      <span className="text-xs font-medium">
                        {simSolved
                          ? "Verification Passed — Ready to Resume Stream"
                          : "Verify you are human (Simulated Cloudflare Turnstile)"}
                      </span>
                    </div>
                    <span className="font-mono text-[11px] text-slate-400">Turnstile</span>
                  </button>
                </div>
              )}

              {info.pinRequired && (
                <div className="rounded-md border border-slate-800 bg-[#0B101B] p-4 space-y-2">
                  <label className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                    <Lock className="h-3.5 w-3.5 text-amber-400" />
                    Challenge Verification PIN
                  </label>
                  <input
                    type="password"
                    value={pin}
                    onChange={(e) => setPin(e.target.value)}
                    placeholder="Enter operator challenge PIN"
                    className="w-full rounded border border-slate-700 bg-[#111827] px-3 py-2 font-mono text-xs text-slate-100 focus:border-blue-500 focus:outline-none"
                  />
                </div>
              )}

              {actionError && (
                <div className="rounded border border-rose-500/40 bg-rose-950/35 px-3.5 py-2.5 text-xs text-rose-200">
                  {actionError}
                </div>
              )}

              <div className="flex items-center justify-end pt-1">
                <button
                  type="button"
                  disabled={submitting || remainingSeconds === 0}
                  onClick={() => void handleVerifyAndResume()}
                  className="inline-flex items-center gap-2 rounded bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500 disabled:opacity-50 whitespace-nowrap shrink-0 cursor-pointer"
                >
                  <ShieldCheck className="h-4 w-4" />
                  {submitting ? "Resuming Stream..." : "Verify & Resume Stream"}
                </button>
              </div>
            </>
          )}
        </div>
      </div>
    </div>
  );
};
