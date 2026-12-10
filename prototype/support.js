/* Minimal standalone runtime for GeoHarness .dc.html prototype screens.
 * Supports: <helmet> (moved into <head>), {{ dotted.path }} holes in text and attributes,
 * <sc-for list as>, <sc-if value>, on* event bindings, and a DCLogic class with setState. */
(function () {
  'use strict';

  var renderFn = function () {};

  function DCLogic(props) {
    this.props = props || {};
    this.state = this.state || {};
  }
  DCLogic.prototype.setState = function (patch) {
    var next = typeof patch === 'function' ? patch(this.state, this.props) : patch;
    this.state = Object.assign({}, this.state, next);
    renderFn();
  };
  DCLogic.prototype.forceUpdate = function () { renderFn(); };
  window.DCLogic = DCLogic;

  var HOLE = /\{\{\s*([^}]+?)\s*\}\}/g;
  var WHOLE = /^\s*\{\{\s*([^}]+?)\s*\}\}\s*$/;

  function lookup(path, scope) {
    path = path.trim();
    if (path === 'true') return true;
    if (path === 'false') return false;
    if (path === 'null') return null;
    if (/^-?\d+(\.\d+)?$/.test(path)) return Number(path);
    if (/^'.*'$|^".*"$/.test(path)) return path.slice(1, -1);
    return path.split('.').reduce(function (o, k) { return o == null ? undefined : o[k]; }, scope);
  }

  function interp(str, scope) {
    var m = str.match(WHOLE);
    if (m) return { whole: true, value: lookup(m[1], scope) };
    return {
      whole: false,
      value: str.replace(HOLE, function (_, p) {
        var v = lookup(p, scope);
        return v == null ? '' : String(v);
      })
    };
  }

  function child(scope, extra) {
    var s = Object.create(scope);
    Object.keys(extra).forEach(function (k) { s[k] = extra[k]; });
    return s;
  }

  function processNode(node, scope, out) {
    if (node.nodeType === 3) {
      var text = node.nodeValue;
      if (text.indexOf('{{') !== -1) {
        var r = interp(text, scope).value;
        text = r == null ? '' : String(r);
      }
      out.appendChild(document.createTextNode(text));
      return;
    }
    if (node.nodeType !== 1) return;
    var tag = node.tagName.toLowerCase();

    if (tag === 'sc-for') {
      var list = interp(node.getAttribute('list') || '', scope).value || [];
      var as = node.getAttribute('as') || 'item';
      list.forEach(function (item, i) {
        var extra = { $index: i };
        extra[as] = item;
        var sc = child(scope, extra);
        node.childNodes.forEach(function (c) { processNode(c, sc, out); });
      });
      return;
    }
    if (tag === 'sc-if') {
      if (interp(node.getAttribute('value') || '', scope).value) {
        node.childNodes.forEach(function (c) { processNode(c, scope, out); });
      }
      return;
    }

    var el = node.cloneNode(false);
    Array.prototype.slice.call(el.attributes).forEach(function (a) {
      if (a.name.indexOf('hint-') === 0) { el.removeAttribute(a.name); return; }
      if (a.value.indexOf('{{') === -1) return;
      var r = interp(a.value, scope);
      if (/^on[a-z]+$/i.test(a.name)) {
        el.removeAttribute(a.name);
        if (typeof r.value === 'function') el.addEventListener(a.name.slice(2).toLowerCase(), r.value);
      } else {
        el.setAttribute(a.name, r.value == null ? '' : String(r.value));
      }
    });
    node.childNodes.forEach(function (c) { processNode(c, scope, el); });
    out.appendChild(el);
  }

  function boot() {
    var xdc = document.querySelector('x-dc');
    if (!xdc) return;
    var helmet = xdc.querySelector('helmet');
    if (helmet) {
      while (helmet.firstChild) document.head.appendChild(helmet.firstChild);
      helmet.remove();
    }
    var tpl = document.createElement('template');
    tpl.innerHTML = xdc.innerHTML;

    var comp = null;
    var src = document.querySelector('script[data-dc-script]');
    if (src) {
      var Component = new Function('DCLogic', src.textContent + '\nreturn Component;')(DCLogic);
      comp = new Component({});
    }

    var host = document.createElement('div');
    host.style.display = 'contents';
    host.addEventListener('submit', function (e) { e.preventDefault(); });
    xdc.replaceWith(host);

    renderFn = function () {
      var vals = comp ? comp.renderVals() : {};
      var frag = document.createDocumentFragment();
      tpl.content.childNodes.forEach(function (c) { processNode(c, vals, frag); });
      host.replaceChildren(frag);
    };
    renderFn();
    document.documentElement.style.visibility = '';
  }

  document.documentElement.style.visibility = 'hidden';
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
