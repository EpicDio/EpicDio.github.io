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

// Remember a simple, necessary-only consent choice. No analytics are installed.
if (!localStorage.getItem('epic-cookie-consent')) {
  const banner = document.createElement('aside');
  banner.className = 'cookie-banner';
  banner.setAttribute('aria-label', 'Cookie preferences');
  banner.innerHTML = `
    <p>We use only necessary storage for sign-in and to remember this choice.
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
