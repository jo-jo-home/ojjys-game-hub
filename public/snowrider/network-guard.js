/* Snow Rider 3D clean build: keep all game network I/O on the hosting origin.
   Blocks the Unity Analytics / Remote Config beacons the engine starts on its own
   (config.uca.cloud.unity3d.com, cdp.cloud.unity3d.com) and any other third-party call. */
(function () {
  function isLocal(input) {
    try {
      var raw = (input && typeof input === 'object' && 'url' in input) ? input.url : String(input);
      if (/^(blob:|data:|file:|about:)/i.test(raw)) return true;
      var u = new URL(raw, window.location.href);
      return u.origin === window.location.origin;
    } catch (e) { return true; }
  }
  var realFetch = window.fetch;
  if (realFetch) {
    window.fetch = function (input, init) {
      if (!isLocal(input)) {
        var label = (input && typeof input === 'object' && input.url) ? input.url : String(input);
        return Promise.reject(new TypeError('Blocked cross-origin request: ' + label));
      }
      return realFetch.call(this, input, init);
    };
  }
  var xhrOpen = XMLHttpRequest.prototype.open;
  var xhrSend = XMLHttpRequest.prototype.send;
  XMLHttpRequest.prototype.open = function (method, url) {
    this.__blockedCrossOrigin = !isLocal(url);
    return xhrOpen.apply(this, arguments);
  };
  XMLHttpRequest.prototype.send = function () {
    if (this.__blockedCrossOrigin) return;
    return xhrSend.apply(this, arguments);
  };
  if (navigator.sendBeacon) {
    var realBeacon = navigator.sendBeacon.bind(navigator);
    navigator.sendBeacon = function (url, data) {
      return isLocal(url) ? realBeacon(url, data) : false;
    };
  }
})();
