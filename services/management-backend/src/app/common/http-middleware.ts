import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { ManagementConfig } from '../../config/app.config.js';
import { ApiError, type ApiCode, type Clock } from './errors.js';
import { UUID_PATTERN, parseStrictJson } from './pagination.js';

export type BoundaryRequest = Request & {
  rawBody?: Buffer;
  managementRequestId?: string;
};

export function requestId(req: BoundaryRequest): string {
  if (!req.managementRequestId) {
    const supplied = req.headers['x-request-id'];
    req.managementRequestId =
      typeof supplied === 'string' && UUID_PATTERN.test(supplied) ? supplied : randomUUID();
  }
  return req.managementRequestId;
}

export function sendError(req: BoundaryRequest, res: Response, error: ApiError): void {
  if (res.headersSent || res.destroyed) return;
  res.setHeader('X-Request-Id', requestId(req));
  res.setHeader('Cache-Control', 'no-store');
  res.status(error.status).json({
    code: error.code,
    message: error.message,
    request_id: requestId(req),
  });
}

export function createRateLimitMiddleware(config: ManagementConfig, clock: Clock) {
  let active = 0;
  let tokens = config.MANAGEMENT_REQUEST_BURST;
  let refillAt = clock.monotonicMs();

  return (req: BoundaryRequest, res: Response, next: NextFunction): void => {
    res.setHeader('X-Request-Id', requestId(req));
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (req.rawHeaders.length > 128) {
      res.setHeader('Connection', 'close');
      sendError(req, res, new ApiError('invalid_request'));
      return;
    }

    const isHealth =
      req.method === 'GET' && (req.url === '/health/live' || req.url === '/health/ready');
    if (!isHealth) {
      const now = clock.monotonicMs();
      tokens = Math.min(
        config.MANAGEMENT_REQUEST_BURST,
        tokens + (Math.max(0, now - refillAt) * config.MANAGEMENT_REQUEST_RATE_PER_SECOND) / 1000,
      );
      refillAt = now;
      if (active >= 16 || tokens < 1) {
        res.setHeader('Connection', 'close');
        sendError(req, res, new ApiError('rate_limited'));
        return;
      }
      tokens -= 1;
      active += 1;
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active -= 1;
        res.off('finish', release);
        res.off('close', release);
      };
      res.once('finish', release);
      res.once('close', release);
    }
    next();
  };
}

export function createStrictJsonBodyMiddleware(maxBytes: number) {
  return (req: BoundaryRequest, res: Response, next: NextFunction): void => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('aborted', onAborted);
      req.off('error', onAborted);
      res.off('close', onClose);
    };

    const fail = (code: ApiCode) => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      res.setHeader('Connection', 'close');
      sendError(req, res, new ApiError(code));
      req.resume();
    };

    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        fail('payload_too_large');
        return;
      }
      chunks.push(chunk);
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      const raw = Buffer.concat(chunks, size);
      req.rawBody = raw;
      chunks.length = 0;
      if (size > 0) {
        if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(req.headers['content-type'] ?? '')) {
          sendError(req, res, new ApiError('invalid_request'));
          return;
        }
        try {
          req.body = parseStrictJson(raw);
        } catch {
          sendError(req, res, new ApiError('invalid_request'));
          return;
        }
      }
      next();
    };

    const onAborted = () => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
      res.destroy();
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      chunks.length = 0;
    };

    const timer = setTimeout(() => fail('invalid_request'), 5000);
    timer.unref();
    res.once('close', onClose);
    req.on('data', onData);
    req.once('end', onEnd);
    req.once('aborted', onAborted);
    req.once('error', onAborted);

    const length = req.headers['content-length'];
    if (length !== undefined && (!/^\d+$/.test(length) || Number(length) > maxBytes)) {
      fail(Number(length) > maxBytes ? 'payload_too_large' : 'invalid_request');
    }
  };
}
