// KIAZ アクセス解析の設定。使うものだけ ID を入れてください（空のままなら何も読み込みません）。
// - CF_TOKEN: Cloudflare Web Analytics のトークン（Cookieを使わない・個人を特定しない統計）
// - GA_ID   : Google アナリティクス4 の測定ID（例 G-XXXXXXXXXX）。Cookieを使います
(function () {
  var CF_TOKEN = '3672017330814fe895ffa0769a0c8ae2';
  var GA_ID = '';

  var host = location.hostname;
  if (host === 'localhost' || host === '127.0.0.1') return;                 // 開発中は計測しない
  if (navigator.doNotTrack === '1' || window.doNotTrack === '1') return;   // 「トラッキング拒否」設定を尊重

  var used = [];
  if (CF_TOKEN) {
    var s = document.createElement('script');
    s.defer = true;
    s.src = 'https://static.cloudflareinsights.com/beacon.min.js';
    s.setAttribute('data-cf-beacon', JSON.stringify({ token: CF_TOKEN }));
    document.head.appendChild(s);
    used.push('Cloudflare Web Analytics');
  }
  if (GA_ID) {
    var g = document.createElement('script');
    g.async = true;
    g.src = 'https://www.googletagmanager.com/gtag/js?id=' + encodeURIComponent(GA_ID);
    document.head.appendChild(g);
    window.dataLayer = window.dataLayer || [];
    window.gtag = function () { window.dataLayer.push(arguments); };
    window.gtag('js', new Date());
    window.gtag('config', GA_ID, { anonymize_ip: true });
    used.push('Google アナリティクス');
  }
  if (used.length) {
    document.addEventListener('DOMContentLoaded', function () {
      var el = document.getElementById('analyticsNotice');
      if (!el) return;
      el.textContent = 'アクセス状況の把握とサイト改善のため、アクセス解析（' + used.join('、') + '）を利用しています。' +
        (GA_ID ? 'Cookieを使用し、' : 'Cookieは使用せず、') + '個人を特定しない統計情報のみを取得します。ブラウザの「トラッキング拒否（Do Not Track）」設定をオンにすると計測されません。';
      el.classList.remove('hidden');
    });
  }
})();
