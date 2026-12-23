'use strict';
var $ = function (id) { return document.getElementById(id); };

function el(tag, props) {
  var e = document.createElement(tag);
  if (props) {
    Object.keys(props).forEach(function (k) {
      var v = props[k];
      if (k === 'class') e.className = v;
      else if (k === 'style') e.style.cssText = v;
      else if (k.indexOf('on') === 0) e[k] = v;
      else e.setAttribute(k, v);
    });
  }
  var kids = Array.prototype.slice.call(arguments, 2);
  (function add(list) {
    list.forEach(function (c) {
      if (c === null || c === undefined || c === false) return;
      if (Array.isArray(c)) return add(c);
      e.appendChild(c.nodeType ? c : document.createTextNode(String(c)));
    });
  })(kids);
  return e;
}
function clearEl(e) { while (e.firstChild) e.removeChild(e.firstChild); }

/* ساعة السيرفر */
var _off = 0;
function setOffset(serverNow) { _off = serverNow - Date.now(); }
function srvNow() { return Date.now() + _off; }

/* اهتزاز */
function vib(p) { try { if (navigator.vibrate) navigator.vibrate(p); } catch (e) { /* ignore */ } }

/* صوت الجرس (بدون ملف صوت) */
var _ctx = null;
function audioUnlock() {
  try {
    if (!_ctx) {
      var AC = window.AudioContext || window.webkitAudioContext;
      if (AC) _ctx = new AC();
    }
    if (_ctx && _ctx.state === 'suspended') _ctx.resume();
  } catch (e) { /* ignore */ }
}
function ding() {
  try {
    audioUnlock();
    if (!_ctx) return;
    var t = _ctx.currentTime;
    [880, 1320, 1760].forEach(function (f, i) {
      var o = _ctx.createOscillator();
      var g = _ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t);
      g.gain.exponentialRampToValueAtTime(0.4 / (i + 1), t + 0.02);
      g.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
      o.connect(g);
      g.connect(_ctx.destination);
      o.start(t);
      o.stop(t + 1.7);
    });
  } catch (e) { /* ignore */ }
}

/* حركات */
function confetti(n) {
  n = n || 60;
  var colors = ['#f5b301', '#22c55e', '#3b82f6', '#ef4444', '#a855f7', '#ec4899'];
  for (var i = 0; i < n; i++) {
    var d = document.createElement('i');
    d.className = 'confetti';
    d.style.left = Math.random() * 100 + 'vw';
    d.style.background = colors[i % colors.length];
    d.style.animationDuration = 1.8 + Math.random() * 1.6 + 's';
    d.style.animationDelay = Math.random() * 0.4 + 's';
    document.body.appendChild(d);
    (function (x) { setTimeout(function () { if (x.parentNode) x.parentNode.removeChild(x); }, 4200); })(d);
  }
}
function shake() {
  document.body.classList.remove('shake');
  void document.body.offsetWidth;
  document.body.classList.add('shake');
  setTimeout(function () { document.body.classList.remove('shake'); }, 700);
}
function flash(kind, big, small) {
  var f = el('div', { class: 'flash ' + kind }, el('div', { class: 'flash-big' }, big), el('div', { class: 'flash-small' }, small || ''));
  document.body.appendChild(f);
  setTimeout(function () { if (f.parentNode) f.parentNode.removeChild(f); }, 2100);
}
function toast(msg) {
  var t = el('div', { class: 'toast' }, msg);
  document.body.appendChild(t);
  setTimeout(function () { if (t.parentNode) t.parentNode.removeChild(t); }, 3200);
}

/* لوحة النقاط */
function scoreboard(box, rows, opts) {
  opts = opts || {};
  clearEl(box);
  if (!rows.length) { box.appendChild(el('div', { class: 'muted' }, 'ما فيه لاعبين بعد')); return; }
  rows.forEach(function (r) {
    var rowEl = el('div', { class: 'srow' + (opts.big ? ' big' : ''), style: 'border-right-color:' + r.color });
    if (opts.dots) rowEl.appendChild(el('span', { class: 'dot ' + (r.connected ? 'on' : 'off') }));
    rowEl.appendChild(el('span', { class: 'srank' }, r.rank ? r.rank : '•'));
    rowEl.appendChild(el('span', { class: 'sname' },
      (r.emoji ? r.emoji + ' ' : '') + r.name,
      (r.members && r.members.length) ? el('small', null, r.members.join('، ')) : null));
    rowEl.appendChild(el('span', { class: 'sscore' }, r.score === null ? '؟' : r.score));
    box.appendChild(rowEl);
  });
}

/* منصة التتويج */
function podium(box, rows, big) {
  clearEl(box);
  var top = rows.filter(function (r) { return r.rank && r.rank <= 3; });
  var winners = top.filter(function (r) { return r.rank === 1; });
  var title = winners.length > 1 ? 'تعادل على المركز الأول' : 'الفائز';
  box.appendChild(el('div', { class: 'win-title' }, '🏆 ' + title));
  box.appendChild(el('div', { class: 'win-name' }, winners.map(function (w) { return (w.emoji ? w.emoji + ' ' : '') + w.name; }).join(' + ')));
  var list = el('div', { class: 'podium' });
  top.forEach(function (r) {
    list.appendChild(el('div', { class: 'pod p' + r.rank, style: 'border-color:' + r.color },
      el('div', { class: 'pod-rank' }, r.rank === 1 ? '🥇' : r.rank === 2 ? '🥈' : '🥉'),
      el('div', { class: 'pod-name' }, (r.emoji ? r.emoji + ' ' : '') + r.name),
      el('div', { class: 'pod-score' }, r.score + ' نقطة'),
      r.tied ? el('div', { class: 'pod-tie' }, 'تعادل') : null));
  });
  box.appendChild(list);
}

/* حركة الأحداث المشتركة */
function handleEvent(e, opts) {
  opts = opts || {};
  if (e.type === 'ruling') {
    if (e.result === 'right') {
      flash('right', '✓', (e.emoji ? e.emoji + ' ' : '') + e.name + (e.value ? '  +' + e.value : ''));
      confetti(70);
      if (!opts.silent) vib(100);
    } else {
      flash('wrong', '✗', (e.emoji ? e.emoji + ' ' : '') + e.name);
      shake();
      if (!opts.silent) vib([300, 100, 300]);
    }
  } else if (e.type === 'early') {
    if (opts.host) toast('⚠ ' + (e.emoji ? e.emoji + ' ' : '') + e.name + ' ضغط بدري (الجرس مقفل)');
  } else if (e.type === 'undo') {
    toast('تم التراجع عن آخر حكم');
  } else if (e.type === 'reveal') {
    flash('reveal', '🏆', 'النتيجة النهائية');
    confetti(110);
    if (!opts.silent) vib([100, 60, 100, 60, 200]);
  } else if (e.type === 'press') {
    if (!opts.silent) vib(150);
  }
}
