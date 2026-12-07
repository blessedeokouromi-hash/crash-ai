// Adapter registry. Real bookmaker adapters are credential-gated: they collect
// ONLY through an authorized, documented feed saved as a credential by an admin.
// No private-API scraping and no password entry, ever.
const { AdapterBase } = require('./base');
const { TestFeedAdapter } = require('./test-feed');

class AuthorizedFeedAdapter extends AdapterBase {
  constructor(def) { super(Object.assign({ verification: 'unverified' }, def)); }
  async collect(integration, credentials) {
    return this.collectAuthorizedFeed(integration, credentials);
  }
}

const ADAPTERS = {
  test_feed: new TestFeedAdapter(),
  sportybet: new AuthorizedFeedAdapter({ id: 'sportybet' }),
  '1xbet': new AuthorizedFeedAdapter({ id: '1xbet' }),
  bet9ja: new AuthorizedFeedAdapter({ id: 'bet9ja' })
};

function get(name) { return ADAPTERS[name] || null; }

module.exports = { get, ADAPTERS };
