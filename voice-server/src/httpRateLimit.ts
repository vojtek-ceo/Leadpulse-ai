import type { NextFunction, Request, Response } from "express";

type LimitWindow = {
  count: number;
  resetAt: number;
};

export function createRateLimitMiddleware(options?: {
  maxRequests?: number;
  windowMs?: number;
}) {
  const maxRequests = options?.maxRequests ?? 120;
  const windowMs = options?.windowMs ?? 60_000;
  const windows = new Map<string, LimitWindow>();

  return (req: Request, res: Response, next: NextFunction) => {
    if (req.path === "/health") return next();
    const key = req.ip || req.socket.remoteAddress || "unknown";
    const now = Date.now();
    if (windows.size > 10_000) {
      for (const [existingKey, existingWindow] of windows) {
        if (existingWindow.resetAt <= now) windows.delete(existingKey);
      }
    }
    const window = windows.get(key);
    if (!window || window.resetAt <= now) {
      windows.set(key, { count: 1, resetAt: now + windowMs });
      return next();
    }
    if (window.count >= maxRequests) {
      res.setHeader("Retry-After", Math.ceil((window.resetAt - now) / 1000));
      res.status(429).json({ error: "Too many requests" });
      return;
    }
    window.count += 1;
    next();
  };
}
