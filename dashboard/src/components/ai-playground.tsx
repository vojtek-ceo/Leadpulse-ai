"use client";

import { useEffect, useRef, useState } from "react";
import type { Copy } from "@/lib/i18n";

type SpeechState = "waiting" | "listening" | "thinking" | "speaking" | "error";
type RecognitionResult = {
  isFinal: boolean;
  0: { transcript: string };
};
type RecognitionEvent = {
  resultIndex: number;
  results: ArrayLike<RecognitionResult>;
};
type BrowserRecognition = {
  lang: string;
  continuous: boolean;
  interimResults: boolean;
  start: () => void;
  stop: () => void;
  abort: () => void;
  onresult: ((event: RecognitionEvent) => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  onend: (() => void) | null;
};
type RecognitionConstructor = new () => BrowserRecognition;

type DemoMessage = {
  role: "user" | "assistant";
  text: string;
};

export function AIPlayground({
  organizationId,
  locale,
  copy,
}: {
  organizationId: string;
  locale: "en" | "cs";
  copy: Copy;
}) {
  const [messages, setMessages] = useState<DemoMessage[]>([]);
  const [history, setHistory] = useState<unknown[]>([]);
  const [state, setState] = useState<Record<string, unknown> | undefined>();
  const [input, setInput] = useState("");
  const [speechState, setSpeechState] = useState<SpeechState>("waiting");
  const [error, setError] = useState("");
  const [micEnabled, setMicEnabled] = useState(false);
  const recognitionRef = useRef<BrowserRecognition | null>(null);

  useEffect(() => {
    const browserWindow = window as unknown as {
      SpeechRecognition?: RecognitionConstructor;
      webkitSpeechRecognition?: RecognitionConstructor;
    };
    const Recognition = browserWindow.SpeechRecognition ??
      browserWindow.webkitSpeechRecognition;
    if (Recognition) recognitionRef.current = new Recognition();
  }, []);

  function stopSpeaking() {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  }

  function speak(text: string) {
    if (!("speechSynthesis" in window) || !text) return;
    stopSpeaking();
    const utterance = new SpeechSynthesisUtterance(text);
    utterance.lang = locale === "cs" ? "cs-CZ" : "en-US";
    utterance.rate = 1;
    utterance.onstart = () => setSpeechState("speaking");
    utterance.onend = () => setSpeechState("waiting");
    utterance.onerror = () => setSpeechState("error");
    window.speechSynthesis.speak(utterance);
  }

  async function sendMessage(rawMessage: string) {
    const message = rawMessage.trim();
    if (!message) return;
    if (!organizationId) {
      setError(copy.selectOrganizationFirst);
      setSpeechState("error");
      return;
    }
    setError("");
    setMessages((items) => [...items, { role: "user", text: message }]);
    setInput("");
    setSpeechState("thinking");
    try {
      stopSpeaking();
      const response = await fetch("/api/demo/conversation", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-organization-id": organizationId,
        },
        body: JSON.stringify({
          message,
          history,
          state,
          locale: locale === "cs" ? "cs-CZ" : "en-US",
        }),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || copy.requestFailed);
      const assistantText = typeof payload.text === "string"
        ? payload.text
        : "I could not generate a response.";
      setHistory(Array.isArray(payload.history) ? payload.history : history);
      setState(payload.state && typeof payload.state === "object" ? payload.state : state);
      setMessages((items) => [...items, { role: "assistant", text: assistantText }]);
      speak(assistantText);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : copy.requestFailed);
      setSpeechState("error");
    }
  }

  function toggleMicrophone() {
    if (!recognitionRef.current) {
      setError(copy.microphoneUnavailable);
      setSpeechState("error");
      return;
    }
    if (micEnabled) {
      recognitionRef.current.stop();
      setMicEnabled(false);
      setSpeechState("waiting");
      return;
    }
    stopSpeaking();
    setSpeechState("listening");
    setMicEnabled(true);
    const recognition = recognitionRef.current;
    recognition.lang = locale === "cs" ? "cs-CZ" : "en-US";
    recognition.continuous = false;
    recognition.interimResults = true;
    recognition.onresult = (event) => {
      let finalText = "";
      let interimText = "";
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index];
        if (result.isFinal) finalText += result[0].transcript;
        else interimText += result[0].transcript;
      }
      if (interimText) setInput(interimText);
      if (finalText) {
        setInput("");
        setMicEnabled(false);
        void sendMessage(finalText);
      }
    };
    recognition.onerror = (event) => {
      setMicEnabled(false);
      setError(`${copy.microphoneError}: ${event.error}`);
      setSpeechState("error");
    };
    recognition.onend = () => {
      setMicEnabled(false);
      if (speechState !== "thinking" && speechState !== "speaking") {
        setSpeechState("waiting");
      }
    };
    recognition.start();
  }

  function interrupt() {
    stopSpeaking();
    recognitionRef.current?.abort();
    setMicEnabled(false);
    setSpeechState("waiting");
  }

  return (
    <div className="playground-grid">
      <section className="playground-stage" aria-label={copy.playground}>
        <div className={`ai-orb ai-orb--${speechState}`} role="img" aria-label={`${copy.playgroundState}: ${speechState}`}>
          <span className="ai-orb__aura ai-orb__aura--outer" />
          <span className="ai-orb__aura ai-orb__aura--inner" />
          <span className="ai-orb__core">
            <span className="ai-orb__flare ai-orb__flare--one" />
            <span className="ai-orb__flare ai-orb__flare--two" />
            <span className="ai-orb__flare ai-orb__flare--three" />
            <span className="ai-orb__particle ai-orb__particle--one" />
            <span className="ai-orb__particle ai-orb__particle--two" />
            <span className="ai-orb__particle ai-orb__particle--three" />
            <span className="ai-orb__particle ai-orb__particle--four" />
          </span>
        </div>
        <div className="playground-status">
          <span className={`playground-status__dot playground-status__dot--${speechState}`} />
          <strong>{copy.playgroundState}</strong>
          <span>{copy[`playgroundState_${speechState}` as keyof Copy] as string}</span>
        </div>
        <div className="button-row playground-controls">
          <button type="button" className="button button--primary" onClick={toggleMicrophone}>
            {micEnabled ? copy.stopListening : copy.startListening}
          </button>
          <button type="button" className="button button--secondary" onClick={interrupt}>
            {copy.interruptAI}
          </button>
        </div>
        {error && <p className="playground-error" role="alert">{error}</p>}
      </section>

      <section className="playground-chat" aria-label={copy.conversation}>
        <div className="playground-chat__messages" aria-live="polite">
          {messages.length === 0 && (
            <div className="playground-empty">
              <strong>{copy.playgroundWelcome}</strong>
              <span>{copy.playgroundWelcomeDetail}</span>
            </div>
          )}
          {messages.map((message, index) => (
            <article className={`playground-message playground-message--${message.role}`} key={`${message.role}-${index}`}>
              <span>{message.role === "user" ? copy.you : copy.aiOperator}</span>
              <p>{message.text}</p>
            </article>
          ))}
        </div>
        <form className="playground-composer" onSubmit={(event) => {
          event.preventDefault();
          void sendMessage(input);
        }}>
          <input
            value={input}
            onChange={(event) => setInput(event.target.value)}
            placeholder={copy.playgroundPlaceholder}
            aria-label={copy.playgroundPlaceholder}
          />
          <button type="submit" className="button button--primary" disabled={!input.trim() || speechState === "thinking"}>
            {copy.send}
          </button>
        </form>
      </section>
    </div>
  );
}
