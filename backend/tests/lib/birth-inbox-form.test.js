const { parse } = require('../../../frontend/js/birth-inbox-form');

describe('birth order inbox paste', () => {
  test('maps the existing Bengali and English field labels and normalizes pricing fields', () => {
    const result = parse([
      'নামঃ নমুনা শিশু',
      'Name: EXAMPLE CHILD',
      'জন্ম তারিখ: ৯/২/২০০৮',
      'লিঙ্গ: মহিলা (Female)',
      'মোবাইল নং: ০১০০০০০০০০০',
      'ওয়ার্ড নং- ০৫',
      'পিতার জন্মনিবন্দ্বন নম্বার: ০০০০০০০০০০০০০০০০০',
      'মাতার নাম: নমুনা মা',
    ].join('\n'));
    expect(result).toEqual({ values: {
      child_name_bn:'নমুনা শিশু', child_name_en:'EXAMPLE CHILD',
      birth_date:'09/02/2008', gender:'female', contact_phone:'01000000000',
      ward_number:'০৫', father_brn:'00000000000000000', mother_name_bn:'নমুনা মা',
    }, invalid:[], unrecognized:0 });
  });

  test('does not fill conflicting or invalid dates and skips empty field placeholders', () => {
    const result = parse('জন্ম তারিখ: 31/02/2008\nজেলা: একটি\nDistrict: আরেকটি\nডাকঘর: N/A\nঅপরিচিত: তথ্য');
    expect(result).toEqual({ values:{}, invalid:['birth_date','district'], unrecognized:1 });
  });
});
