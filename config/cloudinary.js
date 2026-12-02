'use strict';

const env = require('./env');

let sdk = null;

/**
 * The Cloudinary SDK is only needed for media uploads. Requiring it lazily
 * keeps the backend's cold start small (the SDK pulls in a large dependency
 * tree) and avoids the work entirely on instances that never handle uploads.
 */
function getCloudinary() {
  if (!sdk) {
    const { v2 } = require('cloudinary');
    v2.config({
      cloud_name: env.cloudinary.cloudName,
      api_key: env.cloudinary.apiKey,
      api_secret: env.cloudinary.apiSecret,
      secure: true
    });
    sdk = v2;
  }
  return sdk;
}

function assertConfigured() {
  if (!env.cloudinary.cloudName || !env.cloudinary.apiKey || !env.cloudinary.apiSecret) {
    const error = new Error('Cloudinary is not configured on the server');
    error.status = 503;
    error.code = 'CLOUDINARY_NOT_CONFIGURED';
    throw error;
  }
}

module.exports = { getCloudinary, assertConfigured };
