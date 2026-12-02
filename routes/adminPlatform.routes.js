'use strict';

// Split into domain sub-routers under ./admin/*. Kept as the stable require
// target for routes/index.js.
module.exports = require('./admin');
