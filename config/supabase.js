'use strict';

const { createClient } = require('@supabase/supabase-js');
const env = require('./env');

const admin = createClient(env.supabaseUrl, env.supabaseServiceKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
    detectSessionInUrl: false
  },
  global: {
    headers: { 'X-Client-Info': 'tictacarena-backend' }
  }
});

const authClient = createClient(env.supabaseUrl, env.supabaseAnonKey, {
  auth: {
    autoRefreshToken: false,
    persistSession: false,
    detectSessionInUrl: false
  },
  global: {
    headers: { 'X-Client-Info': 'tictacarena-backend-auth' }
  }
});

module.exports = { admin, authClient };
