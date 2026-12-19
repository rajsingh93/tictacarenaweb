'use strict';

const { ApiError } = require('../utils/ApiError');

function validate(schema, source = 'body') {
  return function validationMiddleware(req, res, next) {
    const result = schema.safeParse(req[source] ?? {});
    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        field: issue.path.join('.') || source,
        message: issue.message
      }));
      return next(ApiError.badRequest('VALIDATION_ERROR', 'Please check the submitted information', details));
    }
    req[source] = result.data;
    next();
  };
}

function numericParam(name = 'id') {
  return function numericParamMiddleware(req, res, next) {
    const raw = String(req.params[name] ?? '');
    // Digits only, so signs, decimals, exponents and huge values are rejected
    // before they can reach the database.
    if (!/^\d+$/.test(raw)) {
      return next(ApiError.badRequest('INVALID_ID', 'Invalid identifier'));
    }
    const value = Number(raw);
    if (!Number.isSafeInteger(value) || value <= 0) {
      return next(ApiError.badRequest('INVALID_ID', 'Invalid identifier'));
    }
    req.params[name] = value;
    next();
  };
}

module.exports = { validate, numericParam };
