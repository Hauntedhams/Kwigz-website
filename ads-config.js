// KWIGZ advertising configuration.
// Edit this file to add machines, change ad hours, or mark categories as taken.
// All estimates on the site are computed from these values.
window.KWIGZ_ADS = {
  bannerSeconds: 15,     // every banner displays for 15 seconds
  maxUnits: 33,          // a fully booked machine = 33 advertising slots
  campaignDays: 30,
  approvalDays: 3,       // estimated days from application to going live
  bannerSize: { width: 1080, height: 441 },

  // maxPerCategory caps how many advertisers of the same
  // category can share one machine (null = no cap, until the machine is full).
  tiers: {
    premium:   { label: 'Full Exclusive', prices: [100], maxPerCategory: 1,    note: 'Only one advertiser in your category on this machine.' },
    exclusive: { label: 'Full Exclusive', prices: [100], maxPerCategory: 1,    note: 'Only one advertiser in your category on this machine.' },
    limited:   { label: 'Limited',        prices: [100], maxPerCategory: 2,    note: 'Limited to 1–2 advertisers per category on this machine.' },
    open:      { label: 'Multiple OK',    prices: [100], maxPerCategory: null, note: 'Multiple businesses in your category can advertise here.' },
  },

  categories: [
    { id: 'dui', label: 'DUI / Criminal Defense', icon: 'scales', tier: 'premium' },
    { id: 'injury', label: 'Personal Injury', icon: 'bandage', tier: 'premium' },
    { id: 'bail', label: 'Bail Bonds', icon: 'unlock', tier: 'premium' },
    { id: 'family', label: 'Divorce / Family Law', icon: 'scales', tier: 'exclusive' },
    { id: 'insurance', label: 'Insurance', icon: 'shield', tier: 'exclusive' },
    { id: 'roofing', label: 'Roofing & Storm Damage', icon: 'building', tier: 'exclusive' },
    { id: 'hvac', label: 'HVAC', icon: 'snowflake', tier: 'exclusive' },
    { id: 'plumbing', label: 'Plumbing', icon: 'wrench', tier: 'exclusive' },
    { id: 'medspa', label: 'Med Spa', icon: 'sparkles', tier: 'limited' },
    { id: 'dentist', label: 'Cosmetic Dentist', icon: 'sparkles', tier: 'limited' },
    { id: 'debt', label: 'Debt Relief', icon: 'banknote', tier: 'limited' },
    { id: 'motorcycle', label: 'Motorcycle', icon: 'motorcycle', tier: 'limited' },
    { id: 'autobody', label: 'Auto Body', icon: 'car', tier: 'limited' },
    { id: 'localservices', label: 'Local Services', icon: 'briefcase', tier: 'limited' },
    { id: 'tattoo', label: 'Tattoo', icon: 'pen', tier: 'open' },
    { id: 'barber', label: 'Barber', icon: 'pen', tier: 'open' },
    { id: 'restaurant', label: 'Restaurant', icon: 'utensils', tier: 'open' },
    { id: 'other', label: 'Other', icon: 'sparkles', tier: 'open' },
  ],

  machines: [
    {
      id: 'chopper-johns-phoenix',
      name: "Chopper John's",
      city: 'Phoenix, AZ',
      venueType: 'biker bar',
      address: '2547 E Indian School Rd, Phoenix, AZ 85016',
      // Used by the admin's lead generator to keep prospects within a driving radius.
      lat: 33.495,
      lng: -112.0285,
      adHoursPerDay: 14,          // conservative daily advertising window
      // Category ids currently occupied by an active campaign:
      takenCategories: [],
    },
    {
      id: 'cousins-wappapello',
      name: 'Cousins Bar & Grill',
      city: 'Wappapello, MO',
      venueType: 'lakeside bar & grill',
      address: '38 Wayne 521A, Wappapello, MO 63966',
      lat: 36.927,
      lng: -90.285,
      adHoursPerDay: 14,          // 11 AM – 1 AM (estimate — adjust to the bar's hours)
      takenCategories: [],
    },
  ],
};

// Self-serve plans add one $100 slot at each step.
window.KWIGZ_ADS.slider = { min: 100, max: 500, step: 100, default: 100 };
window.KWIGZ_ADS.estimatedLeadsPerSlot = [5, 10];
window.KWIGZ_ADS.potentialImpressionsPerSlot = 10000;
window.KWIGZ_ADS.revenueExamples = {
  tattoo: { value: 200, sourceLabel: '$200 example; published small-tattoo ranges are $150–$350.', sourceUrl: 'https://tattoopiece.com/how-much-does-a-tattoo-cost/' },
  dui: { value: 2500, state: 'AZ', sourceLabel: '$2,500 example; one Arizona firm reports $2,500–$5,000 for a standard first DUI.', sourceUrl: 'https://oliversonlaw.com/how-much-does-dui-lawyer-cost-arizona/' },
  barber: { value: 40, sourceLabel: '$40 example for one men’s haircut; Booksy reports a $40 median listed price nationwide.', sourceUrl: 'https://blog.booksy.com/us/hair/how-much-does-a-mens-haircut-cost/' },
  hvac: { value: 350, sourceLabel: '$350 example for one HVAC repair; Angi reports this as a national average.', sourceUrl: 'https://www.angi.com/articles/how-much-hvac-repair-cost.htm' },
  plumbing: { value: 341, sourceLabel: '$341 example for one plumbing repair; Angi reports this as a national average.', sourceUrl: 'https://www.angi.com/articles/plumber-cost.htm' },
  roofing: { value: 1177, sourceLabel: '$1,177 example for one roof repair; Angi reports this as a national average.', sourceUrl: 'https://www.angi.com/articles/how-much-do-roof-repairs-cost.htm' },
  medspa: { value: 435, sourceLabel: '$435 example for botulinum-toxin injections; the American Society of Plastic Surgeons reports this as an average cost.', sourceUrl: 'https://www.plasticsurgery.org/cosmetic-procedures/botulinum-toxin/cost' },
  dentist: { value: 449, sourceLabel: '$449 example for professional whitening; Aspen Dental reports this approximate average from its own 2026 data.', sourceUrl: 'https://www.aspendental.com/dental-services/cosmetic-dentistry/cosmetic-dentistry-cost/' },
};
window.KWIGZ_ADS.budgets = [
  { amount: 100, units: 1 },
  { amount: 200, units: 2 },
  { amount: 300, units: 3 },
  { amount: 400, units: 4 },
  { amount: 500, units: 5 },
];

// Pricing tier for a category id (falls back to the open tier).
window.KWIGZ_ADS.tierFor = (categoryId) => {
  const ads = window.KWIGZ_ADS;
  const cat = ads.categories.find(c => c.id === categoryId);
  return ads.tiers[cat && cat.tier] || ads.tiers.open;
};
