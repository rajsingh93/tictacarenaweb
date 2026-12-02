'use strict';

// Split into domain services under ./admin/*; this keeps the controller's
// require target and the 30-name public surface unchanged.
module.exports = {
  ...require('./admin/dashboard.service'),
  ...require('./admin/users.service'),
  ...require('./admin/matches.service'),
  ...require('./admin/tournaments.service'),
  ...require('./admin/export.service')
};
