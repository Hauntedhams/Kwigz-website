const dns = require('node:dns/promises');
const http = require('node:http');
const https = require('node:https');
const net = require('node:net');
const ipaddr = require('ipaddr.js');
const { parse } = require('node-html-parser');
const { extractPhone } = require('./prospecting');

const FIELDS = ['email', 'phone', 'address', 'city', 'state', 'linkedin', 'instagram', 'facebook', 'tiktok'];
const MAX_BYTES = 600 * 1024;
const TIMEOUT_MS = 7000;

function isPublicAddress(address) {
  if (!net.isIP(address)) return false;
  let ip = ipaddr.parse(address);
  if (ip.kind() === 'ipv6' && ip.isIPv4MappedAddress()) ip = ip.toIPv4Address();
  return ip.range() === 'unicast';
}

function pinnedLookup(address, family) {
  return (_host, options, callback) => options.all ? callback(null, [{ address, family }]) : callback(null, address, family);
}

async function fetchPage(url, originHost, redirects = 0) {
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || (url.port && !['80', '443'].includes(url.port))) throw new Error('Website URL must use standard HTTP or HTTPS.');
  if (url.hostname.replace(/^www\./i, '').toLowerCase() !== originHost) throw new Error('Website redirected to a different domain.');
  const addresses = net.isIP(url.hostname) ? [{ address: url.hostname, family: net.isIP(url.hostname) }] : await dns.lookup(url.hostname, { all: true, verbatim: true });
  if (!addresses.length || addresses.some(({ address }) => !isPublicAddress(address))) throw new Error('Website does not resolve to a public address.');
  const { address, family } = addresses[0];
  return new Promise((resolve, reject) => {
    const request = (url.protocol === 'https:' ? https : http).get(url, {
      lookup: pinnedLookup(address, family),
      headers: { 'User-Agent': 'Mozilla/5.0 (compatible; KWIGZ-Admin/1.0; +https://kwigz.com)', Accept: 'text/html' },
      signal: AbortSignal.timeout(TIMEOUT_MS),
    }, (response) => {
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume();
        if (!response.headers.location || redirects >= 3) return reject(new Error('Website redirect limit reached.'));
        try { return resolve(fetchPage(new URL(response.headers.location, url), originHost, redirects + 1)); } catch (error) { return reject(error); }
      }
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.resume();
        return reject(new Error(`Website returned HTTP ${response.statusCode}.`));
      }
      if (!/^(text\/html|application\/xhtml\+xml)(?:;|$)/i.test(response.headers['content-type'] || '')) {
        response.resume();
        return reject(new Error('Website did not return an HTML page.'));
      }
      const chunks = [];
      let size = 0;
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > MAX_BYTES) return response.destroy(new Error('Website page is too large.'));
        chunks.push(chunk);
      });
      response.on('end', () => resolve({ html: Buffer.concat(chunks).toString('utf8'), source: url.href }));
      response.on('error', reject);
    });
    request.on('error', reject);
  });
}

function extractResults(html, field) {
  const root = parse(html);
  const results = [];
  const add = (value) => {
    const text = String(value || '').trim();
    if (text && text.length <= 300 && !results.some((v) => v.toLowerCase() === text.toLowerCase())) results.push(text);
  };
  if (field === 'email') {
    for (const link of root.querySelectorAll('a[href^="mailto:"]')) {
      let value;
      try { value = decodeURIComponent(link.getAttribute('href').slice(7).split('?')[0]); } catch { continue; }
      if (/^[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}$/i.test(value)) add(value);
    }
    root.querySelectorAll('script, style').forEach((node) => node.remove());
    const text = root.text;
    for (const match of text.matchAll(/\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi)) add(match[0]);
  } else if (field === 'phone') {
    const phone = extractPhone(html);
    if (phone) add(phone.display);
  } else if (['address', 'city', 'state'].includes(field)) {
    const visit = (item) => {
      if (!item || typeof item !== 'object') return;
      if (Array.isArray(item)) return item.forEach(visit);
      if (item['@type'] === 'PostalAddress' || (Array.isArray(item['@type']) && item['@type'].includes('PostalAddress'))) {
        if (field === 'address' && item.streetAddress) add([item.streetAddress, item.addressLocality, item.addressRegion, item.postalCode].filter((v) => typeof v === 'string').join(', '));
        if (field === 'city' && typeof item.addressLocality === 'string') add(item.addressLocality);
        if (field === 'state' && typeof item.addressRegion === 'string') add(item.addressRegion);
      }
      Object.values(item).forEach(visit);
    };
    for (const script of root.querySelectorAll('script[type="application/ld+json"]')) {
      try { visit(JSON.parse(script.textContent)); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
  } else {
    const domains = { linkedin: 'linkedin.com', instagram: 'instagram.com', facebook: 'facebook.com', tiktok: 'tiktok.com' };
    for (const link of root.querySelectorAll('a[href]')) {
      try {
        const url = new URL(link.getAttribute('href'));
        const domain = domains[field];
        if (['http:', 'https:'].includes(url.protocol) && (url.hostname === domain || url.hostname.endsWith(`.${domain}`)) && url.pathname.split('/').filter(Boolean).length && !/\/(share|sharer|intent|login|dialog|posts?)\b/i.test(url.pathname)) {
          url.search = ''; url.hash = '';
          add(url.href);
        }
      } catch (error) { if (!(error instanceof TypeError)) throw error; }
    }
  }
  return results.slice(0, 10);
}

async function lookupWebsite(website, field, { loadPage = fetchPage } = {}) {
  if (!FIELDS.includes(field)) throw new Error('Unsupported lookup field.');
  if (!website) throw new Error('Add the business website first, or use Google search.');
  let home;
  try { home = new URL(/^https?:\/\//i.test(website) ? website : `https://${website}`); } catch { throw new Error('Enter a valid business website URL.'); }
  const host = home.hostname.replace(/^www\./i, '').toLowerCase();
  const pages = [home, new URL('/contact', home), new URL('/contact-us', home)];
  const results = [];
  const errors = [];
  for (const url of pages) {
    try {
      const page = await loadPage(url, host);
      for (const value of extractResults(page.html, field)) if (!results.some((r) => r.value.toLowerCase() === value.toLowerCase())) results.push({ value, source: page.source });
    } catch (error) { errors.push(error.message); }
  }
  if (errors.length === pages.length) throw new Error(`Could not read the business website: ${errors[0]}`);
  return { results: results.slice(0, 10), warning: errors.length ? 'Some website pages could not be checked.' : '' };
}

module.exports = { lookupWebsite, extractResults, isPublicAddress, pinnedLookup, FIELDS };
