/* LEXDEN NOVA — catalogue storage pages ("shards").
 *
 * The product list used to live in ONE Firestore document (catalog/products,
 * and its shopper copy catalog/publicProducts). Firestore caps a document at
 * 1 MiB, so a growing catalogue would eventually fail to save.
 *
 * The list is now split across storage pages when it gets big:
 *   catalog/products        head page: { list: [first part], shardCount: N, shardGen }
 *   catalog/products__1     { list: [next part], shardOf: 'products', shardIndex: 1, shardGen }
 *   catalog/products__2     ...
 * With a small catalogue N is 1 and everything stays in the head page, which
 * is exactly the old shape, so old readers keep working until N > 1.
 *
 * shardGen ties pages from the same save together. A reader that sees pages
 * from two different saves (it read in the middle of a save) retries, and if
 * that still fails it throws rather than returning a partial list: a writer
 * that saved a partial list would delete products.
 *
 * Pure helpers with no Firebase dependency. Works in the browser
 * (window.NovaCatalogShards) and in Node (require()).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.NovaCatalogShards = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // Firestore's limit is 1,048,576 bytes per document including field names
  // and overhead. Pages are filled to about 600 KB of JSON to leave room.
  var MAX_SHARD_BYTES = 600000;
  var MAX_SHARDS = 40;
  var SEP = '__';

  function utf8Bytes(str) {
    var s = String(str), n = 0;
    for (var i = 0; i < s.length; i++) {
      var c = s.charCodeAt(i);
      if (c < 0x80) n += 1;
      else if (c < 0x800) n += 2;
      else if (c >= 0xd800 && c <= 0xdbff) { n += 4; i++; }
      else n += 3;
    }
    return n;
  }

  function shardName(base, index) {
    return index === 0 ? String(base) : String(base) + SEP + index;
  }

  // Doc ids that are storage pages of `base` (products__1, products__2, ...).
  function isShardOf(base, docId) {
    var prefix = String(base) + SEP;
    var id = String(docId || '');
    return id.indexOf(prefix) === 0 && /^[0-9]{1,3}$/.test(id.slice(prefix.length));
  }

  // Splits a list into pages of at most maxBytes of JSON each, keeping order.
  // One product larger than a page on its own is refused (it could never save).
  function splitList(list, maxBytes) {
    var limit = maxBytes || MAX_SHARD_BYTES;
    var items = Array.isArray(list) ? list : [];
    var pages = [[]];
    var size = 2;
    for (var i = 0; i < items.length; i++) {
      var bytes = utf8Bytes(JSON.stringify(items[i] === undefined ? null : items[i])) + 1;
      if (bytes + 2 > limit) {
        var id = items[i] && items[i].id != null ? String(items[i].id) : String(i);
        throw new Error('Product "' + id + '" is too large to save (' + Math.round(bytes / 1024) + ' KB). Shorten its description or remove embedded images.');
      }
      if (size + bytes > limit && pages[pages.length - 1].length) {
        pages.push([]);
        size = 2;
      }
      pages[pages.length - 1].push(items[i]);
      size += bytes;
    }
    if (pages.length > MAX_SHARDS) throw new Error('The catalogue is too large to save (' + pages.length + ' storage pages).');
    return pages;
  }

  function newGen() {
    return Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 10);
  }

  // The documents a save writes, in a safe order: extra pages first, the head
  // page last (readers follow the head, so they never see a head pointing at
  // pages that are not written yet). previousCount retires pages the old save
  // used but this one does not.
  //   extra: other top-level fields for the head page (updatedAt, source, ...)
  function planWrite(base, list, extra, previousCount, maxBytes) {
    var pages = splitList(list, maxBytes);
    var gen = newGen();
    var writes = [];
    for (var i = 1; i < pages.length; i++) {
      writes.push({ name: shardName(base, i), data: { list: pages[i], shardOf: String(base), shardIndex: i, shardGen: gen } });
    }
    var prev = Math.max(0, Math.min(MAX_SHARDS, Number(previousCount) || 0));
    for (var j = pages.length; j < prev; j++) {
      writes.push({ name: shardName(base, j), data: { list: [], shardOf: String(base), shardIndex: j, shardGen: gen, retired: true } });
    }
    var head = {};
    if (extra && typeof extra === 'object') for (var k in extra) if (Object.prototype.hasOwnProperty.call(extra, k)) head[k] = extra[k];
    head.list = pages[0];
    head.shardCount = pages.length;
    head.shardGen = gen;
    writes.push({ name: String(base), data: head });
    return { writes: writes, shardCount: pages.length, gen: gen };
  }

  function countOf(head) {
    var n = head && Number(head.shardCount);
    return Number.isInteger(n) && n >= 1 && n <= MAX_SHARDS ? n : 1;
  }

  // Joins a head page and its other pages (already fetched, in index order).
  // Throws when a page is missing or from another save.
  function joinPages(head, others) {
    var list = Array.isArray(head && head.list) ? head.list.slice() : [];
    var n = countOf(head);
    for (var i = 1; i < n; i++) {
      var page = others[i - 1];
      if (!page) throw new Error('Catalogue storage page ' + i + ' is missing.');
      if (head.shardGen && page.shardGen !== head.shardGen) {
        var err = new Error('Catalogue storage pages are from different saves.');
        err.code = 'SHARD_MISMATCH';
        throw err;
      }
      if (Array.isArray(page.list)) for (var j = 0; j < page.list.length; j++) list.push(page.list[j]);
    }
    return list;
  }

  // Reads a whole list. getDoc(name) must resolve to the document's data
  // object, or null when it does not exist. Resolves to null when the head
  // page does not exist, else { head, list, shardCount }.
  function readList(getDoc, base, attempts) {
    var tries = attempts || 3;
    function once() {
      return Promise.resolve(getDoc(String(base))).then(function (head) {
        if (!head) return null;
        var n = countOf(head);
        var names = [];
        for (var i = 1; i < n; i++) names.push(shardName(base, i));
        return Promise.all(names.map(function (nm) { return getDoc(nm); })).then(function (others) {
          return { head: head, list: joinPages(head, others), shardCount: n };
        });
      });
    }
    function attempt(left) {
      return once().catch(function (e) {
        if (left > 1 && e && (e.code === 'SHARD_MISMATCH' || /storage page/.test(e.message))) {
          return new Promise(function (r) { setTimeout(r, 400); }).then(function () { return attempt(left - 1); });
        }
        throw e;
      });
    }
    return attempt(tries);
  }

  return {
    MAX_SHARD_BYTES: MAX_SHARD_BYTES,
    MAX_SHARDS: MAX_SHARDS,
    utf8Bytes: utf8Bytes,
    shardName: shardName,
    isShardOf: isShardOf,
    splitList: splitList,
    planWrite: planWrite,
    countOf: countOf,
    joinPages: joinPages,
    readList: readList,
  };
});
