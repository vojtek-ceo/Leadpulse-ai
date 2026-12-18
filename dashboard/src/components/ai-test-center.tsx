"use client";

import { useMemo, useState } from "react";
import type { Copy } from "@/lib/i18n";

type TestResult = {
  id: string;
  category: string;
  name: string;
  situation: string;
  messages: string[];
  criteria: string[];
  passed: boolean;
  score: number;
  responses: Array<{ user: string; assistant: string; intentCategory: string }>;
  simulatedActions: Array<{ tool: string; allowed: boolean; simulated: true; reason?: string }>;
  error: string | null;
};

export function AITestCenter({
  organizationId,
  locale,
  copy,
}: {
  organizationId: string;
  locale: "en" | "cs";
  copy: Copy;
}) {
  const [category, setCategory] = useState("");
  const [loading, setLoading] = useState("");
  const [error, setError] = useState("");
  const [report, setReport] = useState<{
    passed: number;
    failed: number;
    total: number;
    successRate: number;
    results: TestResult[];
  } | null>(null);

  const categories = useMemo(() => [
    "Natural Czech",
    "Intent",
    "Interruptions",
    "Context",
    "Incomplete answers",
    "Complaints",
    "Objections",
    "Callback",
    "Booking",
    "Security",
    "Consent",
    "Errors",
  ], []);

  async function runTests(scenarioId?: string, categoryName?: string) {
    if (!organizationId) {
      setError(copy.selectOrganizationFirst);
      return;
    }
    setError("");
    setLoading(scenarioId ?? categoryName ?? "all");
    try {
      const response = await fetch("/api/demo/tests/run", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-organization-id": organizationId,
        },
        body: JSON.stringify({
          locale: locale === "cs" ? "cs-CZ" : "en-US",
          ...(scenarioId ? { scenarioId } : {}),
          ...(categoryName ? { category: categoryName } : {}),
        }),
        signal: AbortSignal.timeout(180_000),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || copy.requestFailed);
      setReport(payload);
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : copy.requestFailed);
    } finally {
      setLoading("");
    }
  }

  return (
    <div className="test-center">
      <div className="test-center__toolbar">
        <label>
          {copy.testCategory}
          <select value={category} onChange={(event) => setCategory(event.target.value)}>
            <option value="">{copy.testAllCategories}</option>
            {categories.map((item) => (
              <option value={item} key={item}>{item}</option>
            ))}
          </select>
        </label>
        <div className="button-row">
          <button
            type="button"
            className="button button--secondary"
            disabled={Boolean(loading)}
            onClick={() => void runTests(undefined, category || undefined)}
          >
            {loading === (category || "all") ? copy.testing : copy.runCategory}
          </button>
          <button
            type="button"
            className="button button--primary"
            disabled={Boolean(loading)}
            onClick={() => void runTests()}
          >
            {loading === "all" ? copy.testing : copy.runFullSuite}
          </button>
        </div>
      </div>

      {error && <p className="playground-error" role="alert">{error}</p>}

      {report && (
        <section className="test-summary" aria-live="polite">
          <div className="test-summary__score">
            <strong>{Math.round(report.successRate * 100)}%</strong>
            <span>{copy.testSuccessRate}</span>
          </div>
          <div className="test-summary__stats">
            <span><strong>{report.passed}</strong>{copy.testPassed}</span>
            <span><strong>{report.failed}</strong>{copy.testFailed}</span>
            <span><strong>{report.total}</strong>{copy.testTotal}</span>
          </div>
        </section>
      )}

      {report?.results.map((result) => (
        <article className={`test-result test-result--${result.passed ? "pass" : "fail"}`} key={result.id}>
          <header className="test-result__header">
            <div>
              <span>{result.category}</span>
              <h3>{result.name}</h3>
            </div>
            <strong>{result.passed ? "PASS" : "FAIL"}</strong>
          </header>
          <p className="test-result__situation"><b>{copy.testSituation}</b> {result.situation}</p>
          <div className="test-result__columns">
            <div>
              <b>{copy.testMessages}</b>
              {result.messages.map((message) => (
                <p key={message} className="test-result__message">“{message}”</p>
              ))}
            </div>
            <div>
              <b>{copy.testCriteria}</b>
              {result.criteria.map((criterion) => <p key={criterion}>{criterion}</p>)}
            </div>
          </div>
          {result.responses.length > 0 && (
            <details className="test-result__responses">
              <summary>{copy.testResponses}</summary>
              {result.responses.map((response, index) => (
                <div key={`${response.user}-${index}`}>
                  <p><b>{copy.you}:</b> {response.user}</p>
                  <p><b>{copy.aiOperator}:</b> {response.assistant || "—"}</p>
                  <small>Intent: {response.intentCategory}</small>
                </div>
              ))}
            </details>
          )}
          {result.error && <p className="test-result__error">{result.error}</p>}
        </article>
      ))}

      {!report && (
        <div className="test-center__empty">
          {copy.testCenterDescription}
        </div>
      )}
    </div>
  );
}
