/* ===================================================================
   The move-out season bar.

   The text used to be typed into nine pages by hand and changed when
   someone remembered. On 1 December 2026 every page still said
   "Booking now for late November", which tells a visitor the business
   has stopped paying attention — the opposite of what the bar is for.

   So it works the date out instead. The bar's static text is a true
   sentence for the whole season, which is what a crawler and anyone
   without JavaScript sees; this narrows it to the fortnight ahead,
   and hides the bar entirely once the season is over.

   The two weeks come from the site's own existing promise: "give us
   two weeks and you'll get the date you want". The date we are
   booking FOR is therefore a fortnight out, not today.
   =================================================================== */
(function () {
  var bar = document.getElementById('season-bar');
  if (!bar) return;

  var MONTHS = ['January', 'February', 'March', 'April', 'May', 'June',
    'July', 'August', 'September', 'October', 'November', 'December'];

  /* The student move-out wave runs from the end of exams through to the
     start of the next academic year. Outside it the bar would be
     claiming a season that is not happening, so it goes away. */
  var SEASON = [9, 10, 11, 0, 1]; // October to February

  var target = new Date();
  target.setDate(target.getDate() + 14);

  if (SEASON.indexOf(target.getMonth()) === -1) {
    bar.hidden = true;
    return;
  }

  var d = target.getDate();
  var part = d <= 10 ? 'early' : (d <= 20 ? 'mid' : 'late');
  var text = bar.querySelector('.season-bar__text');
  if (text) {
    text.textContent = 'Booking now for ' + part + ' ' +
      MONTHS[target.getMonth()] +
      ". Give us two weeks and you'll get the date you want.";
  }
})();
