/* Nav dropdown niceties.

   The menus are <details> elements, so they already open, close and
   take the keyboard with no JavaScript. This only adds the three
   things a <details> cannot do on its own:

     - opening one closes the other
     - clicking anywhere else closes them
     - Escape closes them and puts focus back on the button

   If this file never loads, the nav still works. */
(function () {
  'use strict';

  var drops = [].slice.call(document.querySelectorAll('.site-nav .navdrop'));
  if (!drops.length) return;

  function closeAll(except) {
    drops.forEach(function (d) {
      if (d !== except) { d.open = false; }
    });
  }

  drops.forEach(function (d) {
    d.addEventListener('toggle', function () {
      if (d.open) { closeAll(d); }
    });
  });

  document.addEventListener('click', function (e) {
    var inside = drops.some(function (d) { return d.contains(e.target); });
    if (!inside) { closeAll(null); }
  });

  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var open = drops.filter(function (d) { return d.open; })[0];
    if (!open) return;
    closeAll(null);
    var s = open.querySelector('summary');
    if (s) { s.focus(); }
  });
})();
