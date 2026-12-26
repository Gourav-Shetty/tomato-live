import { useEffect, useRef, useState, type FormEvent } from "react";
import { AnimatePresence, motion } from "motion/react";
import { Icon } from "./Icons";
import { Spinner } from "./ui";
import { api } from "../lib/api";
import { useScrollLock } from "../lib/hooks";
import type { SupportAnswer } from "../lib/types";

type Message = { id: number; role: "user" | "assistant"; text: string; tools?: string[] };

const SUGGESTIONS = ["Where is my order?", "Why is it late?", "What's my ETA?", "What status is my order in?"];

export function SupportDrawer({ open, onClose, orderId }: { open: boolean; onClose: () => void; orderId: string }) {
  const [messages, setMessages] = useState<Message[]>([
    { id: 0, role: "assistant", text: "Hi, I'm Tomato Concierge. I answer from your real order data — status, rider location, ETA and delay reasons. What would you like to know?" },
  ]);
  const [input, setInput] = useState("");
  const [busy, setBusy] = useState(false);
  const nextId = useRef(1);
  const inputRef = useRef<HTMLInputElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  useScrollLock(open);

  useEffect(() => {
    if (!open) return;
    const timer = window.setTimeout(() => inputRef.current?.focus(), 260);
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener("keydown", onKey);
    };
  }, [open, onClose]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages, busy]);

  async function ask(question: string) {
    const trimmed = question.trim();
    if (trimmed === "" || busy) return;
    setInput("");
    setMessages((current) => [...current, { id: nextId.current++, role: "user", text: trimmed }]);
    setBusy(true);
    try {
      const res = await api<SupportAnswer>("/api/support/ask", {
        method: "POST",
        body: { question: trimmed, order_id: orderId },
      });
      setMessages((current) => [...current, { id: nextId.current++, role: "assistant", text: res.answer, tools: res.tools_used }]);
    } catch (error) {
      setMessages((current) => [
        ...current,
        { id: nextId.current++, role: "assistant", text: error instanceof Error ? `I could not check that: ${error.message}` : "I could not check that right now." },
      ]);
    } finally {
      setBusy(false);
    }
  }

  function onSubmit(event: FormEvent) {
    event.preventDefault();
    void ask(input);
  }

  return (
    <AnimatePresence>
      {open ? (
        <motion.div className="fixed inset-0 z-[110] bg-ink/45 backdrop-blur-[3px]" initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} transition={{ duration: 0.18 }} onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
          <motion.aside
            className="absolute inset-y-0 right-0 flex w-full max-w-[430px] flex-col border-l border-line bg-surface shadow-[-30px_0_80px_-30px_rgba(0,0,0,0.45)]"
            role="dialog"
            aria-modal="true"
            aria-label="Tomato Concierge"
            initial={{ x: "100%" }}
            animate={{ x: 0 }}
            exit={{ x: "100%" }}
            transition={{ type: "spring", stiffness: 360, damping: 36 }}
          >
            <header className="flex items-center justify-between gap-3 border-b border-line px-5 py-4">
              <div className="flex items-center gap-3">
                <span className="flex h-10 w-10 items-center justify-center rounded-2xl bg-ink text-paper">
                  <Icon name="chat" size={19} />
                </span>
                <div>
                  <div className="font-display text-[21px] font-semibold leading-none tracking-[-0.015em]">Tomato Concierge</div>
                  <div className="mt-1 font-mono text-[9.5px] uppercase tracking-[0.16em] text-muted">Grounded in your order</div>
                </div>
              </div>
              <button type="button" className="icon-btn" onClick={onClose} aria-label="Close concierge">
                <Icon name="close" size={18} />
              </button>
            </header>

            <div ref={scrollRef} className="flex-1 space-y-3 overflow-y-auto px-5 py-5">
              {messages.map((message) => (
                <div key={message.id} className={`flex ${message.role === "user" ? "justify-end" : "justify-start"}`}>
                  <div className={`max-w-[88%] rounded-2xl px-4 py-3 text-[13px] leading-relaxed ${message.role === "user" ? "rounded-br-md bg-ink text-paper" : "rounded-bl-md border border-line bg-paper text-ink"}`}>
                    <p className="whitespace-pre-wrap">{message.text}</p>
                    {message.tools && message.tools.length > 0 ? (
                      <div className="mt-2.5 flex flex-wrap gap-1.5">
                        {message.tools.map((tool) => (
                          <span key={tool} className="rounded-full border border-line-strong bg-surface px-2 py-0.5 font-mono text-[9px] uppercase tracking-[0.08em] text-muted">
                            {tool.replaceAll("_", " ")}
                          </span>
                        ))}
                      </div>
                    ) : null}
                  </div>
                </div>
              ))}
              {busy ? (
                <div className="flex justify-start">
                  <div className="inline-flex items-center gap-2 rounded-2xl rounded-bl-md border border-line bg-paper px-4 py-3 text-[12.5px] text-muted">
                    <Spinner size={15} />
                    Checking your order…
                  </div>
                </div>
              ) : null}
            </div>

            <div className="border-t border-line px-5 py-4">
              <div className="mb-3 flex flex-wrap gap-1.5">
                {SUGGESTIONS.map((suggestion) => (
                  <button key={suggestion} type="button" className="rounded-full border border-line bg-paper px-3 py-1.5 text-[11.5px] font-semibold text-ink transition-colors hover:border-ink disabled:opacity-50" onClick={() => void ask(suggestion)} disabled={busy}>
                    {suggestion}
                  </button>
                ))}
              </div>
              <form className="flex items-center gap-2" onSubmit={onSubmit}>
                <label htmlFor="concierge-input" className="sr-only">
                  Ask about your order
                </label>
                <input id="concierge-input" ref={inputRef} className="input" value={input} onChange={(event) => setInput(event.target.value)} placeholder="Ask about this order…" maxLength={2000} />
                <button type="submit" className="btn btn-primary !px-4" disabled={busy || input.trim() === ""} aria-label="Send question">
                  <Icon name="send" size={17} />
                </button>
              </form>
            </div>
          </motion.aside>
        </motion.div>
      ) : null}
    </AnimatePresence>
  );
}
