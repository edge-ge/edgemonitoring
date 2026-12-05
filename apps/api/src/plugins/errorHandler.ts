/**
 * errorHandler plugin
 *
 * Replaces Fastify's default error handler, which (a) returns the raw thrown
 * message to the client even for unexpected 500s and (b) logs a full stack
 * trace at level 50 for every rejected request.
 *
 * Security / ops rules:
 *  - ZodError -> 400 with field paths only. The issue array (expected types,
 *    schema shape, received values) is never echoed; public routes such as
 *    /auth/login are reachable unauthenticated.
 *  - Intentional 4xx (@fastify/sensible httpErrors, Fastify parser/validation
 *    errors) keep their status and message: those messages are authored to be
 *    client-safe.
 *  - Anything else is unexpected: client gets a generic 500 body, the full
 *    error (with stack) is logged server-side at `error` level.
 *  - Expected client rejections (4xx) are logged as ONE warn line with no
 *    stack, so a flood of bad requests cannot rotate the container log.
 */

import fp from "fastify-plugin";
import { ZodError } from "zod";
import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { STATUS_CODES } from "node:http";

const MAX_REPORTED_FIELDS = 10;
const MAX_FIELD_LEN = 64;

function summarizeZodFields(err: ZodError): string[] {
  const fields = new Set<string>();
  for (const issue of err.issues) {
    const path = issue.path.map((p) => String(p)).join(".") || "(root)";
    fields.add(path.slice(0, MAX_FIELD_LEN));
    if (fields.size >= MAX_REPORTED_FIELDS) break;
  }
  return [...fields];
}

function isZodError(err: unknown): err is ZodError {
  return err instanceof ZodError || (err as { name?: string } | null)?.name === "ZodError";
}

function errorHandler(err: FastifyError | Error, req: FastifyRequest, reply: FastifyReply): void {
  if (isZodError(err)) {
    req.log.warn({ statusCode: 400, fieldCount: err.issues.length }, "request validation failed");
    void reply.status(400).send({
      statusCode: 400,
      error: "Bad Request",
      message: "Invalid request",
      fields: summarizeZodFields(err)
    });
    return;
  }

  const statusCode = (err as FastifyError).statusCode;

  if (typeof statusCode === "number" && statusCode >= 400 && statusCode < 500) {
    req.log.warn({ statusCode, code: (err as FastifyError).code }, "request rejected");
    void reply.status(statusCode).send({
      statusCode,
      error: STATUS_CODES[statusCode] ?? "Error",
      message: err.message
    });
    return;
  }

  // Unexpected failure: full detail server-side only.
  const status = typeof statusCode === "number" && statusCode >= 500 && statusCode < 600 ? statusCode : 500;
  req.log.error({ err }, "unhandled error");
  void reply.status(status).send({
    statusCode: status,
    error: STATUS_CODES[status] ?? "Internal Server Error",
    message: "Internal server error"
  });
}

async function errorHandlerPluginImpl(app: FastifyInstance): Promise<void> {
  app.setErrorHandler(errorHandler);
}

// fp() so setErrorHandler applies to the root instance and all child routes.
export const errorHandlerPlugin = fp(errorHandlerPluginImpl, {
  name: "errorHandler",
  fastify: "5.x"
});
