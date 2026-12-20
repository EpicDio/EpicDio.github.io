// Mobile nav toggle
const hamburger = document.querySelector('.hamburger');
const navLinks  = document.querySelector('.nav-links');

if (hamburger && navLinks) {
  hamburger.addEventListener('click', () => {
    navLinks.classList.toggle('open');
    hamburger.setAttribute('aria-expanded', navLinks.classList.contains('open'));
  });

  // Close nav when a link is clicked
  navLinks.querySelectorAll('a').forEach(link => {
    link.addEventListener('click', () => {
      navLinks.classList.remove('open');
      hamburger.setAttribute('aria-expanded', 'false');
    });
  });
}

function addCalendarPeriod(startDate, period) {
  const monthOffset = period === 'month' ? 1 : 0;
  const yearOffset = period === 'year' ? 1 : 0;
  if (!monthOffset && !yearOffset) throw new RangeError('Unsupported plan period.');

  const year = startDate.getFullYear() + yearOffset;
  const month = startDate.getMonth() + monthOffset;
  const day = startDate.getDate();
  const lastDay = new Date(year, month + 1, 0).getDate();
  return new Date(year, month, Math.min(day, lastDay));
}

function formatLocalDate(date) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

document.querySelectorAll('.plan-link[data-period]').forEach(link => {
  link.addEventListener('click', () => {
    const startDate = new Date();
    const endDate = addCalendarPeriod(startDate, link.dataset.period);
    const body = [
      `Hi, I would like to enroll in ${link.dataset.plan} (${link.dataset.price}).`,
      `Requested plan period: ${formatLocalDate(startDate)} to ${formatLocalDate(endDate)}.`,
      'My service address: [enter address].',
      'My contact phone: [enter number].',
      'Please contact me with enrollment and cash/check payment next steps.'
    ].join(' ');
    link.href = `sms:+16503339477?body=${encodeURIComponent(body)}`;
  });
});

// Remember a simple, necessary-only consent choice. No analytics are installed.
if (!localStorage.getItem('epic-cookie-consent')) {
  const banner = document.createElement('aside');
  banner.className = 'cookie-banner';
  banner.setAttribute('aria-label', 'Cookie preferences');
  banner.innerHTML = `
    <p>We use necessary browser storage to remember this choice.
      <a href="cookies.html">Cookies policy</a></p>
    <div class="cookie-actions">
      <button type="button" class="btn btn-outline cookie-decline">Decline</button>
      <button type="button" class="btn btn-primary cookie-accept">Accept</button>
    </div>`;
  document.body.appendChild(banner);
  banner.querySelectorAll('button').forEach(button => {
    button.addEventListener('click', () => {
      localStorage.setItem('epic-cookie-consent', button.classList.contains('cookie-accept') ? 'accepted' : 'declined');
      banner.remove();
    });
  });
}

// Fade-in on scroll
if ('IntersectionObserver' in window) {
  const observer = new IntersectionObserver((entries) => {
    entries.forEach(entry => {
      if (entry.isIntersecting) {
        entry.target.classList.add('visible');
        observer.unobserve(entry.target);
      }
    });
  }, { threshold: 0.12 });

  document.querySelectorAll('.fade-in').forEach(el => observer.observe(el));
} else {
  document.querySelectorAll('.fade-in').forEach(el => el.classList.add('visible'));
}
