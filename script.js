// === Navbar scroll effect (only on home page) ===
const navbar = document.getElementById('navbar');
if (navbar && !navbar.classList.contains('scrolled')) {
  const onScroll = () => navbar.classList.toggle('scrolled', window.scrollY > 50);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

// === Slide-out menu (top-left) ===
const menuBtn = document.getElementById('menuBtn');
const menuClose = document.getElementById('menuClose');
const menuOverlay = document.getElementById('menuOverlay');
const siteMenu = document.getElementById('siteMenu');

if (menuBtn && siteMenu && menuOverlay) {
  const setMenu = (open) => {
    siteMenu.classList.toggle('open', open);
    menuOverlay.classList.toggle('open', open);
    document.body.classList.toggle('menu-open', open);
    siteMenu.setAttribute('aria-hidden', String(!open));
    menuBtn.setAttribute('aria-expanded', String(open));
  };
  menuBtn.addEventListener('click', () => setMenu(true));
  if (menuClose) menuClose.addEventListener('click', () => setMenu(false));
  menuOverlay.addEventListener('click', () => setMenu(false));
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });
  siteMenu.querySelectorAll('a').forEach(a => a.addEventListener('click', () => setMenu(false)));
}

// === Scroll-based fade-in animations ===
const observer = new IntersectionObserver((entries) => {
  entries.forEach(entry => {
    if (entry.isIntersecting) {
      entry.target.classList.add('visible');
      observer.unobserve(entry.target);
    }
  });
}, { threshold: 0.1, rootMargin: '0px 0px -30px 0px' });

document.querySelectorAll(
  '.value-card, .section-header, .showcase-grid, .profit-card, .agreement-card, .credential-card, .liability-block, .contact-form, .sidebar-card, .download-content, .hero-grid'
).forEach(el => {
  el.classList.add('fade-in');
  observer.observe(el);
});

document.querySelectorAll('.value-grid, .credentials-grid, .agreement-grid').forEach(grid => {
  Array.from(grid.children).forEach((child, i) => {
    child.style.transitionDelay = `${i * 0.08}s`;
  });
});

// === Lead capture ===
// Only a confirmed save counts as a successful submission.
const LEADS_ENDPOINT = window.KWIGZ_LEADS_ENDPOINT || '/api/leads';
const FALLBACK_EMAIL = 'kwigzvending@gmail.com';

async function submitLead(payload) {
  const res = await fetch(LEADS_ENDPOINT, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok || data.ok !== true) throw new Error(data.error || 'Your submission could not be saved.');
  return data;
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const r = new FileReader();
    r.onload = () => resolve(r.result);
    r.onerror = reject;
    r.readAsDataURL(file);
  });
}

function isValidEmail(v) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);
}

const BUSINESS_ACTIVITY_LEVELS = [
  { label: 'Slow', payout: 80 },
  { label: 'Light', payout: 140 },
  { label: 'Steady', payout: 200 },
  { label: 'Active', payout: 300 },
  { label: 'Busy', payout: 500 },
  { label: 'Packed', payout: 800 },
  { label: 'Full House', payout: 1200 },
];

function businessRevenueScenario(index, drinkPrice = 7) {
  const level = BUSINESS_ACTIVITY_LEVELS[index] || BUSINESS_ACTIVITY_LEVELS[0];
  const price = Number(drinkPrice);
  const averageDrinkPrice = Number.isFinite(price) && price >= 0 ? price : 7;
  const sales = level.payout / 6;
  const dailySales = sales / 30;
  return { ...level, averageDrinkPrice, sales, dailySales, drinksMin: sales * 2, drinksMax: sales * 3, revenueMin: sales * 2 * averageDrinkPrice, revenueMax: sales * 3 * averageDrinkPrice };
}

function advertiserRevenueScenario(leads, conversionPercent, customerValue) {
  if (conversionPercent === '' || customerValue === '') return null;
  const conversion = Number(conversionPercent);
  const value = Number(customerValue);
  if (!Number.isFinite(conversion) || conversion < 0 || conversion > 100 || !Number.isFinite(value) || value < 0 || value > 10000000) return null;
  return leads.map((count) => count * conversion / 100 * value);
}

// === Qualifier wizard (home page) ===
const qualifier = document.getElementById('qualifier');
if (qualifier) {
  const answers = {};
  const steps = qualifier.querySelectorAll('.q-step');

  const showStep = (name) => {
    steps.forEach(s => s.classList.toggle('is-active', s.dataset.step === name));
    const top = qualifier.getBoundingClientRect().top + window.scrollY - 90;
    if (Math.abs(window.scrollY - top) > 40) window.scrollTo({ top, behavior: 'smooth' });
  };

  // /advertiser and /business are standalone entry pages that skip the chooser.
  const pagePath = (location.pathname.match(/^\/(advertiser|business)(?:\.html)?\/?$/) || [])[1];
  const firstStep = (path) => (path === 'business' ? 'b-revenue' : 'a1');

  qualifier.querySelectorAll('.path-card').forEach(card => {
    card.addEventListener('click', () => {
      location.href = `/${card.dataset.path}`;
    });
  });

  if (pagePath) {
    document.body.classList.add('path-page');
    answers.path = pagePath;
    steps.forEach(s => s.classList.toggle('is-active', s.dataset.step === firstStep(pagePath)));
    document.title = pagePath === 'advertiser'
      ? 'Advertise on KWIGZ Machines — See If You Qualify'
      : 'Host a KWIGZ Machine — See If You Qualify';
    window.scrollTo(0, 0);
  }

  const failReason = document.getElementById('failReason');
  qualifier.querySelectorAll('.q-opt').forEach(opt => {
    opt.addEventListener('click', () => {
      opt.parentElement.querySelectorAll('.q-opt').forEach(o => o.classList.remove('selected'));
      opt.classList.add('selected');
      answers[opt.dataset.key] = opt.dataset.answer;
      if (opt.dataset.pass === 'false' && failReason) {
        failReason.textContent = opt.dataset.key === 'age21'
          ? 'All venue partners must be 21 or older to host a nicotine vending machine.'
          : 'Our units need at least 3 ft of open wall space to be installed safely.';
      }
      setTimeout(() => showStep(opt.dataset.next), 180);
    });
  });

  qualifier.querySelectorAll('.q-back').forEach(btn => {
    btn.addEventListener('click', () => {
      if (pagePath && btn.dataset.back === 'choose') { location.href = '/#qualify'; return; }
      showStep(btn.dataset.back);
    });
  });

  const venueActivity = document.getElementById('venueActivity');
  const venueDrinkPrice = document.getElementById('venueDrinkPrice');
  const renderVenueScenario = () => {
    const scenario = businessRevenueScenario(Number(venueActivity.value), venueDrinkPrice.value);
    const format = (value) => value.toLocaleString('en-US', { maximumFractionDigits: 0 });
    document.getElementById('venueActivityLabel').textContent = scenario.label;
    document.getElementById('venueDrinks').textContent = `${format(scenario.drinksMin)}–${format(scenario.drinksMax)}`;
    document.getElementById('venueDrinkRevenue').textContent = `$${format(scenario.revenueMin)}–$${format(scenario.revenueMax)}`;
    document.getElementById('venuePayout').textContent = `$${format(scenario.payout)}`;
    const dailySalesLabel = scenario.dailySales.toLocaleString('en-US', { minimumFractionDigits: 1, maximumFractionDigits: 1 });
    document.getElementById('venueAssumption').textContent = `Assumes about ${dailySalesLabel} vape sales per day (${format(scenario.sales)} per 30-day month), $6 per vape sold, and every buyer staying for 2–3 additional drinks at $${scenario.averageDrinkPrice} each.`;
    venueActivity.setAttribute('aria-valuetext', `${scenario.label}: ${scenario.dailySales} example vape sales per day`);
    venueActivity.style.setProperty('--pct', `${Number(venueActivity.value) / 6 * 100}%`);
  };
  venueActivity.addEventListener('input', renderVenueScenario);
  venueDrinkPrice.addEventListener('input', renderVenueScenario);
  document.getElementById('venueContinue').addEventListener('click', () => showStep('b1'));
  renderVenueScenario();

  // --- Advertiser wizard ---
  const ADS = window.KWIGZ_ADS;
  if (ADS) {
    // Live availability from the lead server overrides the static config, so
    // campaigns approved in /admin mark categories taken without a code change.
    fetch(LEADS_ENDPOINT.replace(/\/leads$/, '/availability'))
      .then(r => {
        if (!r.ok) throw new Error(`Availability request failed (${r.status})`);
        return r.json();
      })
      .then(data => {
        if (!data || !Array.isArray(data.machines)) throw new Error('Invalid machine availability response');
        data.machines.forEach(live => {
          const m = ADS.machines.find(x => x.id === live.id);
          if (m) {
            m.takenCategories = Array.from(new Set([...(m.takenCategories || []), ...live.takenCategories]));
            m.counts = live.counts || {};
            m.usedUnits = live.usedUnits;
          } else if (typeof live.id === 'string' && typeof live.name === 'string' &&
                     typeof live.city === 'string' && Number.isFinite(live.adHoursPerDay)) {
            ADS.machines.push({ ...live });
          }
        });
        if (answers.categoryId) renderMachines();
      })
      .catch(err => console.warn('Live availability could not be loaded; final availability will be confirmed on review.', err));

    const fmt = (n) => Math.round(n).toLocaleString('en-US');
    const money = (n) => `$${n}`;
    const escapeHtml = (s) => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
    const catById = (id) => ADS.categories.find(c => c.id === id);
    const machineById = (id) => ADS.machines.find(m => m.id === id);
    const icon = (name) => `<svg class="site-icon" aria-hidden="true" focusable="false"><use href="icons.svg#${name}"></use></svg>`;

    // Conservative estimate: assume the machine is fully booked (maxUnits), so a
    // lighter rotation only ever means *more* plays than quoted.
    const estimateMonthlyPlays = (machine, units) => {
      const totalUnits = Math.max(ADS.maxUnits, units);
      const rotationSeconds = ADS.bannerSeconds * totalUnits;
      const playsPerHour = 3600 / rotationSeconds;
      return playsPerHour * machine.adHoursPerDay * ADS.campaignDays * units;
    };

    const campaignDates = () => {
      const start = new Date();
      start.setDate(start.getDate() + ADS.approvalDays);
      const end = new Date(start);
      end.setDate(end.getDate() + ADS.campaignDays - 1);
      const f = (d) => d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
      return { start, end, label: `${f(start)} – ${f(end)}` };
    };

    // Step 1: categories
    const catGrid = document.getElementById('catGrid');
    catGrid.innerHTML = ADS.categories.map(c =>
      `<button type="button" class="q-opt cat-opt" data-cat="${c.id}"><span class="cat-icon">${icon(c.icon)}</span><span>${c.label}</span></button>`
    ).join('');
    catGrid.querySelectorAll('.cat-opt').forEach(btn => {
      btn.addEventListener('click', () => {
        catGrid.querySelectorAll('.cat-opt').forEach(b => b.classList.remove('selected'));
        btn.classList.add('selected');
        answers.category = catById(btn.dataset.cat).label;
        answers.categoryId = btn.dataset.cat;
        renderMachines();
        if (ADS.machines.length) renderBudgets(ADS.machines[0]);
        setTimeout(() => showStep('a3'), 180);
      });
    });

    // Step 2: machines with availability for the chosen category
    const machineList = document.getElementById('machineList');
    const renderMachines = () => {
      machineList.innerHTML = ADS.machines.map(m => {
        const taken = false;
        const spotsOpen = m.usedUnits == null ? null : Math.max(0, ADS.maxUnits - m.usedUnits);
        return `<button type="button" class="machine-card ${taken ? 'is-taken' : ''}" data-machine="${escapeHtml(m.id)}">
          <div class="machine-info">
            <h4>${escapeHtml(m.name)}</h4>
            <p>${escapeHtml(m.city)} · ${m.adHoursPerDay} advertising hrs/day</p>
            <span class="machine-open">${spotsOpen === null ? 'Availability confirmed on review' : `${spotsOpen} ad slots open`}</span>
          </div>
          <span class="avail-badge ${taken ? 'taken' : 'open'}">${icon(taken ? 'lock' : 'check-circle')} ${answers.category} ${taken ? 'taken' : 'available'}</span>
        </button>`;
      }).join('');
      machineList.querySelectorAll('.machine-card').forEach(card => {
        card.addEventListener('click', () => {
          const m = machineById(card.dataset.machine);
          answers.machine = `${m.name} — ${m.city}`;
          answers.machineId = m.id;
          card.parentElement.querySelectorAll('.machine-card').forEach(c => c.classList.remove('selected'));
          card.classList.add('selected');
          renderBudgets(m);
          const selected = ADS.budgets.find(b => b.units === answers.units) || ADS.budgets[0];
          renderSummary(m, selected);
        });
      });
    };

    // Step 3: sliding-scale plan — more spend, more plays
    const planRange = document.getElementById('planRange');
    const budgetNote = document.getElementById('budgetNote');
    const sl = ADS.slider;
    let planMachine = null;
    let planScenarioKey = '';
    const customerValue = document.getElementById('planCustomerValue');
    const conversion = document.getElementById('planConversion');
    const playsAt = (m, units) => estimateMonthlyPlays(m, units);
    const estimatedLeads = (units) => ADS.estimatedLeadsPerSlot.map(n => n * units).join('–');
    const potentialImpressions = (units) => `${fmt(ADS.potentialImpressionsPerSlot * units / 1000)}K+`;
    const updatePlan = () => {
      const units = Number(planRange.value);
      const amount = ADS.budgets.find(b => b.units === units).amount;
      const plays = playsAt(planMachine, units);
      planRange.style.setProperty('--pct', `${((units - 1) / (ADS.budgets.length - 1)) * 100}%`);
      planRange.setAttribute('aria-valuetext', `${units} advertising slot${units === 1 ? '' : 's'}, ${money(amount)} per month`);
      document.getElementById('planAmount').textContent = money(amount);
      document.getElementById('planUnits').textContent = `${units} advertising slot${units === 1 ? '' : 's'}`;
      document.getElementById('planPlays').textContent = `~${fmt(plays)}`;
      document.getElementById('planDailyPlays').textContent = `~${fmt(plays / ADS.campaignDays)}`;
      document.getElementById('planImpressions').textContent = potentialImpressions(units);
      document.getElementById('planLeads').textContent = estimatedLeads(units);
      const revenue = advertiserRevenueScenario(ADS.estimatedLeadsPerSlot.map(n => n * units), conversion.value, customerValue.value);
      document.getElementById('planRevenue').textContent = revenue ? `$${fmt(revenue[0])}–$${fmt(revenue[1])}` : 'Enter valid assumptions';
    };
    const renderBudgets = (m) => {
      planMachine = m;
      const scenarioKey = `${answers.categoryId || ''}|${m.id || m.city || ''}`;
      if (scenarioKey !== planScenarioKey) {
        const candidate = ADS.revenueExamples[answers.categoryId];
        const isArizona = /,\s*(AZ|Arizona)\s*$/i.test(m.city || '');
        const example = candidate && (!candidate.state || (candidate.state === 'AZ' && isArizona)) ? candidate : null;
        customerValue.value = example ? String(example.value) : '';
        document.getElementById('planSourceNote').textContent = example ? example.sourceLabel : 'No pricing example is available for this business and location; enter your own customer value.';
        const source = document.getElementById('planSourceLink');
        source.hidden = !example;
        if (example) source.href = example.sourceUrl;
        else source.removeAttribute('href');
        planScenarioKey = scenarioKey;
      }
      answers.tier = 'Sliding scale';
      document.getElementById('planTitle').textContent = 'Choose your monthly plan';
      const selected = ADS.budgets.find(b => b.amount === answers.budget) || ADS.budgets[0];
      Object.assign(planRange, { min: 1, max: ADS.budgets.length, step: 1, value: selected.units });
      document.getElementById('planMin').textContent = '1 slot';
      document.getElementById('planMax').textContent = `${ADS.budgets.find(b => b.amount === sl.max).units} slots`;
      budgetNote.textContent = `Estimates assume a fully booked rotation, continuous ${ADS.bannerSeconds}-second banners, ${m.adHoursPerDay} advertising hours/day at ${m.name}, and ${ADS.campaignDays} days/month. Potential impressions are a planning estimate that scales with slots, not measured views or unique people. Lead estimates are based on one slot's experience over approximately one month and assume results scale with slots. Actual results vary and are not guaranteed. Availability is confirmed during review.`;
      updatePlan();
    };
    planRange.addEventListener('input', updatePlan);
    customerValue.addEventListener('input', updatePlan);
    conversion.addEventListener('input', updatePlan);
    document.getElementById('planContinue').addEventListener('click', () => {
      const b = ADS.budgets.find(x => x.units === Number(planRange.value));
      if (!b) return;
      answers.budget = b.amount;
      answers.units = b.units;
      answers.estPlays = Math.round(playsAt(planMachine, b.units));
      renderSummary(planMachine, b);
      showStep('a4');
    });
    // Step 4: summary
    const summaryEl = document.getElementById('campaignSummary');
    const renderSummary = (m, b) => {
      const dates = campaignDates();
      const localISO = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
      answers.campaignStart = localISO(dates.start);
      answers.campaignEnd = localISO(dates.end);
      summaryEl.innerHTML = `
        <div class="summary-row"><span>Machine</span><strong>${escapeHtml(m.name)} · ${escapeHtml(m.city)}</strong></div>
        <div class="summary-row"><span>Category</span><strong>${answers.category} <em>(${answers.tier})</em></strong></div>
        <div class="summary-row"><span>Plan</span><strong>${money(b.amount)} / month</strong></div>
        <div class="summary-row"><span>Banner</span><strong>${ADS.bannerSeconds}-second banner · ${b.units} advertising slot${b.units === 1 ? '' : 's'}</strong></div>
        <div class="summary-row summary-highlight"><span>Est. scheduled plays</span><strong>~${fmt(answers.estPlays)} / month</strong></div>
        <div class="summary-row"><span>Potential local impressions</span><strong>${potentialImpressions(b.units)} / month<em>Estimate only, not measured views</em></strong></div>
        <div class="summary-row"><span>Est. leads</span><strong>${estimatedLeads(b.units)} / month<em>Estimate only, not guaranteed</em></strong></div>
        <div class="summary-row"><span>Campaign length</span><strong>${ADS.campaignDays} days · ${dates.label}<em>starts on approval, renews monthly</em></strong></div>`;
    };

    qualifier.querySelectorAll('[data-go]').forEach(btn => {
      btn.addEventListener('click', () => showStep(btn.dataset.go));
    });

    // Step 4: details continue to the final machine selection.
    document.getElementById('adDetailsContinue').addEventListener('click', () => {
      const form = document.getElementById('advertiserApplyForm');
      const missing = Array.from(form.querySelectorAll('[required]')).filter(i => !i.value.trim());
      form.querySelectorAll('.invalid').forEach(i => i.classList.remove('invalid'));
      if (missing.length) {
        missing.forEach(i => i.classList.add('invalid'));
        form.querySelector('.lead-error').textContent = 'Please fill in the required fields.';
        form.querySelector('.lead-error').hidden = false;
        missing[0].focus();
        return;
      }
      const email = form.querySelector('input[name="email"]');
      if (!isValidEmail(email.value.trim())) {
        email.classList.add('invalid');
        form.querySelector('.lead-error').textContent = 'Please enter a valid email address.';
        form.querySelector('.lead-error').hidden = false;
        email.focus();
        return;
      }
      form.querySelector('.lead-error').hidden = true;
      showStep('a6');
    });

    // Step 5: submit from the selected machine.
    document.getElementById('advertiserFinalSubmit').addEventListener('click', async () => {
      const errorEl = document.getElementById('advertiserFinalError');
      const submitBtn = document.getElementById('advertiserFinalSubmit');
      if (!answers.machineId) {
        errorEl.textContent = 'Please select a machine first.';
        errorEl.hidden = false;
        return;
      }
      const form = document.getElementById('advertiserApplyForm');
      const fields = Array.from(new FormData(form).entries())
        .filter(([key, value]) => key !== 'email' && !(value instanceof File) && String(value).trim());
      const bannerFile = form.querySelector('input[type="file"]')?.files?.[0];
      const email = form.querySelector('input[name="email"]').value.trim();
      const payload = {
        type: form.dataset.type,
        email,
        ...Object.fromEntries(fields),
        ...answers,
        page: window.location.href,
        submittedAt: new Date().toISOString(),
      };
      submitBtn.disabled = true;
      try {
        if (bannerFile) payload.banner = { name: bannerFile.name, type: bannerFile.type, dataUrl: await readFileAsDataUrl(bannerFile) };
        await submitLead(payload);
        document.getElementById('machineList').hidden = true;
        submitBtn.hidden = true;
        document.querySelector('[data-step="a6"] .q-back').hidden = true;
        document.getElementById('advertiserApplicationDone').hidden = false;
        errorEl.hidden = true;
      } catch (err) {
        console.error('Advertiser application failed', err);
        errorEl.textContent = `We couldn't save your submission. Please retry or email ${FALLBACK_EMAIL} directly.`;
        errorEl.hidden = false;
      } finally {
        submitBtn.disabled = false;
      }
    });

    // Banner upload preview + dimension check
    const bannerInput = document.getElementById('ad-banner');
    const uploadBox = document.getElementById('uploadBox');
    const preview = document.getElementById('uploadPreview');
    const warn = document.getElementById('uploadWarn');
    const clearBanner = () => {
      bannerInput.value = '';
      preview.hidden = true;
      uploadBox.hidden = false;
      warn.hidden = true;
    };
    document.getElementById('uploadRemove').addEventListener('click', clearBanner);
    bannerInput.addEventListener('change', () => {
      const file = bannerInput.files[0];
      if (!file) return clearBanner();
      if (file.size > 5 * 1024 * 1024) {
        warn.textContent = 'That file is over 5 MB. Please upload a smaller image.';
        warn.hidden = false;
        bannerInput.value = '';
        return;
      }
      const url = URL.createObjectURL(file);
      const img = preview.querySelector('img');
      img.onload = () => {
        const { width: w, height: h } = ADS.bannerSize;
        document.getElementById('uploadDims').textContent = `${img.naturalWidth} × ${img.naturalHeight}`;
        if (img.naturalWidth !== w || img.naturalHeight !== h) {
          warn.textContent = `Heads up: your banner is ${img.naturalWidth} × ${img.naturalHeight}. The machine displays ${w} × ${h} — we can resize it, but it may crop.`;
          warn.hidden = false;
        } else {
          warn.hidden = true;
        }
        URL.revokeObjectURL(url);
      };
      img.src = url;
      document.getElementById('uploadName').textContent = file.name;
      preview.hidden = false;
      uploadBox.hidden = true;
    });
  }

  qualifier.querySelectorAll('.lead-form').forEach(form => {
    form.querySelectorAll('input').forEach(i => i.addEventListener('input', () => i.classList.remove('invalid')));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const emailInput = form.querySelector('input[name="email"]');
      const errorEl = form.querySelector('.lead-error');
      const submitBtn = form.querySelector('button[type="submit"]');
      const email = emailInput.value.trim();

      const missing = Array.from(form.querySelectorAll('[required]')).filter(i => !i.value.trim());
      missing.forEach(i => i.classList.add('invalid'));
      if (missing.length) {
        errorEl.textContent = 'Please fill in the required fields.';
        errorEl.hidden = false;
        missing[0].focus();
        return;
      }
      form.querySelectorAll('.invalid').forEach(i => i.classList.remove('invalid'));

      if (!isValidEmail(email)) {
        emailInput.classList.add('invalid');
        errorEl.textContent = 'Please enter a valid email address.';
        errorEl.hidden = false;
        emailInput.focus();
        return;
      }
      emailInput.classList.remove('invalid');
      errorEl.hidden = true;

      const fields = Array.from(new FormData(form).entries())
        .filter(([k, v]) => k !== 'email' && !(v instanceof File) && String(v).trim());
      const bannerFile = form.querySelector('input[type="file"]')?.files?.[0];

      const payload = {
        type: form.dataset.type,
        email,
        ...Object.fromEntries(fields),
        ...answers,
        page: window.location.href,
        submittedAt: new Date().toISOString(),
      };
      submitBtn.disabled = true;
      const originalLabel = submitBtn.textContent;
      submitBtn.textContent = 'Sending…';

      try {
        if (bannerFile) {
          payload.banner = { name: bannerFile.name, type: bannerFile.type, dataUrl: await readFileAsDataUrl(bannerFile) };
        }
        await submitLead(payload);
      } catch (err) {
        console.error('Lead submission failed', err);
        errorEl.textContent = `We couldn't save your submission. Please retry or email ${FALLBACK_EMAIL} directly.`;
        errorEl.hidden = false;
        return;
      } finally {
        submitBtn.disabled = false;
        submitBtn.textContent = originalLabel;
      }

      form.hidden = true;
      const done = form.parentElement.querySelector('.lead-done');
      if (done) done.hidden = false;
    });
  });
}

// === Contact form handling ===
const contactForm = document.getElementById('contactForm');
const formSuccess = document.getElementById('formSuccess');

if (contactForm && formSuccess) {
  const errorEl = document.createElement('p');
  errorEl.className = 'lead-error';
  errorEl.setAttribute('role', 'alert');
  errorEl.hidden = true;
  contactForm.append(errorEl);
  contactForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const button = contactForm.querySelector('button[type="submit"]');
    if (button.disabled) return;
    button.disabled = true;
    errorEl.hidden = true;

    const data = Object.fromEntries(new FormData(contactForm).entries());
    const payload = { type: 'contact', ...data, page: window.location.href, submittedAt: new Date().toISOString() };

    try {
      await submitLead(payload);
    } catch (err) {
      console.error('Contact submission failed', err);
      errorEl.textContent = `We couldn't save your request. Please retry or email ${FALLBACK_EMAIL} directly.`;
      errorEl.hidden = false;
      return;
    } finally {
      button.disabled = false;
    }

    contactForm.style.display = 'none';
    const sidebar = document.querySelector('.contact-sidebar');
    if (sidebar) sidebar.style.display = 'none';

    formSuccess.classList.add('show');
    formSuccess.scrollIntoView({ behavior: 'smooth', block: 'center' });
  });
}
