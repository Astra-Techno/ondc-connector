const axios = require('axios');
const address = require('./internalAddress');

// For addresses other companies give us (bap_uri, bpp_uri): never to a server inside our own network, not even
// by way of a redirect. Otherwise the same as axios.post.
const postOutside = async (url, payload, config = {}) => {
  if (address.isInternalHost(new URL(url).hostname)) throw Object.assign(new Error('internal address'), { code: 'INTERNAL_ADDRESS' });
  return axios.post(url, payload, { ...config, httpAgent: address.agents['http:'], httpsAgent: address.agents['https:'], maxRedirects: 0 });
};

module.exports = { postOutside };
