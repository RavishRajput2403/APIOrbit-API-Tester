'use strict';
/**
 * GET /api/config
 * Tells the frontend what the server is set up to do. Contains no secrets.
 */
const { allowedHosts, send } = require('./_lib');

module.exports = (req, res) => {
  send(res, 200, {
    passwordRequired: Boolean(process.env.ACCESS_PASSWORD),
    teamTokenAvailable: Boolean(process.env.API_TOKEN),
    allowedHosts: allowedHosts(),
  }, 'private, max-age=300'); // the browser reuses this for 5 minutes, so switching pages doesn't wait on it
};
