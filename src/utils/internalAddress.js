const net = require('net');
const dns = require('dns');
const http = require('http');
const https = require('https');

const blocked = new net.BlockList(); // an IPv4 rule also covers ::ffff:a.b.c.d
for (const range of ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.0.0.0/24',
  '192.168.0.0/16', '198.18.0.0/15', '224.0.0.0/4', '240.0.0.0/4']) blocked.addSubnet(range.split('/')[0], Number(range.split('/')[1]), 'ipv4');
// 64:ff9b:: and 2002:: wrap an IPv4 address, which could be an internal one
for (const range of ['::/96', '64:ff9b::/32', '2002::/16', 'fc00::/7', 'fe80::/10', 'ff00::/8'])
  blocked.addSubnet(range.split('/')[0], Number(range.split('/')[1]), 'ipv6');

const address = {
  isInternal: ip => blocked.check(ip, net.isIPv6(ip) ? 'ipv6' : 'ipv4'),

  // For a host name in a URL. A name that resolves to an internal address is caught by lookup.
  isInternalHost: host => {
    const name = host.replace(/^\[|\]$/g, '');
    return net.isIP(name) ? address.isInternal(name) : /(^|\.)localhost\.?$/i.test(name);
  },

  // dns.lookup for an http(s) Agent. Checking the address that is really used leaves no gap for a name that changes.
  lookup: (host, options, done) => dns.lookup(host, { ...options, all: true }, (err, found) => {
    if (err) return done(err);
    if (found.some(a => address.isInternal(a.address))) {
      return done(Object.assign(new Error('internal address'), { code: 'INTERNAL_ADDRESS' }));
    }
    return options.all ? done(null, found) : done(null, found[0].address, found[0].family);
  }),
};

address.agents = {
  'http:': new http.Agent({ lookup: (...args) => address.lookup(...args) }),
  'https:': new https.Agent({ lookup: (...args) => address.lookup(...args) }),
};

module.exports = address;
