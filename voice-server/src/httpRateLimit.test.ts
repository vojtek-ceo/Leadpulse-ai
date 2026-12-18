import { describe, it } from "node:test";
import assert from "node:assert/strict";
import type { NextFunction, Request, Response } from "express";
import { createRateLimitMiddleware } from "./httpRateLimit.js";

describe("HTTP rate limiting", () => {
  it("allows requests below the limit and rejects excess requests", () => {
    const middleware = createRateLimitMiddleware({
      maxRequests: 2,
      windowMs: 60_000,
    });
    const req = {
      path: "/api/test",
      ip: "127.0.0.1",
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as Request;
    let status = 200;
    let nextCalls = 0;
    const res = {
      setHeader() {},
      status(value: number) {
        status = value;
        return this;
      },
      json() {
        return this;
      },
    } as unknown as Response;
    const next: NextFunction = () => { nextCalls += 1; };

    middleware(req, res, next);
    middleware(req, res, next);
    middleware(req, res, next);

    assert.equal(nextCalls, 2);
    assert.equal(status, 429);
  });

  it("does not rate limit the health endpoint", () => {
    const middleware = createRateLimitMiddleware({
      maxRequests: 1,
      windowMs: 60_000,
    });
    const req = {
      path: "/health",
      ip: "127.0.0.1",
      socket: { remoteAddress: "127.0.0.1" },
    } as unknown as Request;
    let nextCalls = 0;
    const res = {
      setHeader() {},
      status() { return this; },
      json() { return this; },
    } as unknown as Response;
    middleware(req, res, () => { nextCalls += 1; });
    middleware(req, res, () => { nextCalls += 1; });
    assert.equal(nextCalls, 2);
  });
});
