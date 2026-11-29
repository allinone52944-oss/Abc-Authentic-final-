'use strict';

window.createAdminCategoryPanel = function ({ esc, bn, jqAttr, modal, closeModal, show, tabs, catOptions, getGeneration }) {
  function render(cats, allServices) {
    const counts = new Map();
    for (const service of allServices) {
      const count = counts.get(service.category_id) || { auto: 0, manual: 0 };
      const mode = service.type === 'manual' && !String(service.engine_id || '').trim() ? 'manual' : 'auto';
      count[mode]++;
      counts.set(service.category_id, count);
    }
    let html = '<section class="adm-category-list" aria-label="সেবা ক্যাটাগরি">' +
      '<p class="adm-category-help">গ্রাহকের স্বয়ংক্রিয় মেনুতে ক্যাটাগরি এই ক্রমে দেখাবে। নিষ্ক্রিয় ক্যাটাগরির স্বয়ংক্রিয় সেবা “অন্যান্য সেবা”-তে দেখা যাবে।</p>' +
      '<p id="admCategoryStatus" class="adm-category-status" role="status" hidden></p>';
    if (!cats.length) html += '<p class="adm-category-empty">এখনো কোনো ক্যাটাগরি তৈরি করা হয়নি।</p>';
    cats.forEach((category, index) => {
      const name = category.name_bn || category.name;
      const count = counts.get(category.id) || { auto: 0, manual: 0 };
      const active = category.status === 'active';
      const id = jqAttr(category.id);
      const move = (direction, label, arrow, disabled) =>
        '<button type="button" class="mini-btn" data-cat-move aria-label="' + esc(name + ' ' + label) +
        '" onclick="AdmCat.move(' + id + ',' + direction + ')"' + (disabled ? ' disabled' : '') + '>' + arrow + '</button>';
      html += '<article class="adm-category-row">' +
        '<span class="adm-category-icon" aria-hidden="true">' + esc(category.icon || '📁') + '</span>' +
        '<div class="adm-category-info"><h3>' + esc(name) + '</h3>' +
          (category.name_bn && category.name !== name ? '<small>' + esc(category.name) + '</small>' : '') +
          '<div class="adm-category-counts"><span>স্বয়ংক্রিয় ' + bn(count.auto) + '</span><span>অর্ডার ' + bn(count.manual) + '</span></div>' +
        '</div><span class="adm-category-state ' + (active ? 'is-active' : '') + '">' +
          (active ? 'সক্রিয়' : 'নিষ্ক্রিয়') + '</span>' +
        '<div class="adm-category-actions">' +
          move(-1, 'উপরে নিন', '↑', index === 0) +
          move(1, 'নিচে নিন', '↓', index === cats.length - 1) +
          '<button type="button" class="mini-btn" onclick="AdmCat.viewServices(' + id + ')">সেবা দেখুন</button>' +
          '<button type="button" class="mini-btn" onclick="AdmCat.edit(' + id + ')">সম্পাদনা</button>' +
          '<button type="button" class="mini-btn danger" onclick="AdmCat.del(' + id + ',this)">মুছুন</button>' +
        '</div></article>';
    });
    html += '</section>';
    return html;
  }

  let categoryOrderSaving = false;

  function categoryError(code) {
    return {
      INVALID_NAME: 'ক্যাটাগরির নাম ২ থেকে ১৬০ অক্ষরের মধ্যে দিন।',
      INVALID_STATUS: 'স্ট্যাটাসটি সঠিক নয়।',
      NOT_FOUND: 'ক্যাটাগরিটি আর পাওয়া যাচ্ছে না। তালিকা আবার খুলুন।',
      CATEGORY_ORDER_CHANGED: 'ক্যাটাগরির তালিকা বদলেছে। নতুন ক্রম দেখে আবার চেষ্টা করুন।',
    }[code] || 'পরিবর্তন নিশ্চিত করা যায়নি। তালিকা দেখে আবার চেষ্টা করুন।';
  }

  async function categoryRequest(path, method, body) {
    const response = await ABC.api('/admin/service-categories' + path, { method, body });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data) {
      const error = new Error(categoryError(data?.error));
      error.code = data?.error;
      throw error;
    }
    return data;
  }

  function categoryForm(category) {
    const field = (name, label, value, max) =>
      '<label class="field"><span>' + label + '</span><input name="' + name + '" type="text" maxlength="' + max +
      '" value="' + esc(value || '') + '"></label>';
    const status = category ? '<label class="field"><span>ক্যাটাগরির অবস্থা</span><select name="status">' +
      '<option value="active">সক্রিয়</option><option value="disabled"' + (category.status === 'disabled' ? ' selected' : '') +
      '>নিষ্ক্রিয়</option></select></label>' : '';
    modal(category ? 'ক্যাটাগরি সম্পাদনা' : 'নতুন ক্যাটাগরি',
      '<form id="admCategoryForm" class="adm-category-form">' +
      field('name_bn', 'বাংলা নাম', category?.name_bn, 160) +
      field('name', 'ইংরেজি নাম (ঐচ্ছিক)', category?.name, 160) +
      field('icon', 'আইকন (ঐচ্ছিক)', category?.icon || '📁', 20) +
      status + '<p class="adm-category-status" role="alert" hidden></p>' +
      '<button class="btn" type="submit">সংরক্ষণ করুন</button></form>');
    const form = document.getElementById('admCategoryForm');
    form.addEventListener('submit', async event => {
      event.preventDefault();
      const submit = form.querySelector('[type="submit"]');
      if (submit.disabled) return;
      const message = form.querySelector('[role="alert"]');
      message.hidden = true;
      const fields = new FormData(form);
      const nameBn = fields.get('name_bn').trim();
      const name = fields.get('name').trim() || nameBn;
      if ((nameBn && nameBn.length < 2) || name.length < 2) {
        message.textContent = categoryError('INVALID_NAME');
        message.hidden = false;
        return;
      }
      const body = { name, name_bn: nameBn, icon: fields.get('icon').trim() || '📁' };
      if (category) body.status = fields.get('status');
      const generation = getGeneration();
      submit.disabled = true;
      try {
        const result = await categoryRequest(category ? '/' + encodeURIComponent(category.id) : '', category ? 'PUT' : 'POST', body);
        if (!result.category?.id) throw new Error(categoryError());
        if (form.isConnected) closeModal();
        if (generation === getGeneration()) show('services');
      } catch (error) {
        message.textContent = error.message || categoryError();
        message.hidden = false;
      } finally {
        submit.disabled = false;
      }
    });
  }

  return {
    render,
    createForm() {
      categoryForm(null);
    },
    edit(id) {
      const category = tabs._cats?.find(item => item.id === id);
      if (category) categoryForm(category);
    },
    viewServices(id) {
      clearTimeout(window._svcSearchTimer);
      tabs._svcView = 'services';
      tabs._svcCatFilter = id;
      tabs._svcTypeFilter = '';
      tabs._svcSearch = '';
      show('services');
    },
    async inlineCreate(selectId) {
      const select = document.getElementById(selectId);
      if (!select || select.dataset.categorySaving) return;
      const name = prompt('নতুন ক্যাটাগরির নাম লিখুন:')?.trim();
      if (!name) return;
      select.dataset.categorySaving = '1';
      try {
        const { category } = await categoryRequest('', 'POST', { name, name_bn: name, icon: '📁' });
        if (!category?.id) throw new Error(categoryError());
        tabs._cats = [...(tabs._cats || []), category];
        if (select.isConnected) select.innerHTML = catOptions(category.id);
      } catch (error) {
        alert(error.message || categoryError());
      } finally {
        delete select.dataset.categorySaving;
      }
    },
    async del(id, button) {
      const category = tabs._cats?.find(item => item.id === id);
      if (!category || button.disabled) return;
      const count = Number(category.service_count || 0);
      const name = category.name_bn || category.name;
      if (!confirm('“' + name + '” ক্যাটাগরি মুছবেন?' +
          (count ? '\n' + bn(count) + 'টি সেবার ক্যাটাগরি সরবে। যুক্ত স্বয়ংক্রিয় সেবা “অন্যান্য সেবা”-তে দেখা যাবে।' : ''))) return;
      const generation = getGeneration();
      button.disabled = true;
      try {
        const data = await categoryRequest('/' + encodeURIComponent(id) + '?confirm=yes', 'DELETE');
        if (!data.ok) throw new Error(categoryError());
        if (tabs._svcCatFilter === id) tabs._svcCatFilter = '';
        if (generation === getGeneration()) show('services');
      } catch (error) {
        const status = document.getElementById('admCategoryStatus');
        if (status && generation === getGeneration()) {
          status.hidden = false;
          status.textContent = error.message || categoryError();
        }
      } finally {
        button.disabled = false;
      }
    },
    async move(id, direction) {
      if (categoryOrderSaving || ![-1, 1].includes(direction)) return;
      const previousOrder = (tabs._cats || []).map(item => item.id);
      const from = previousOrder.indexOf(id);
      const to = from + direction;
      if (from < 0 || to < 0 || to >= previousOrder.length) return;
      const order = [...previousOrder];
      [order[from], order[to]] = [order[to], order[from]];
      const generation = getGeneration();
      const status = document.getElementById('admCategoryStatus');
      const buttons = [...document.querySelectorAll('[data-cat-move]:not(:disabled)')];
      categoryOrderSaving = true;
      buttons.forEach(button => { button.disabled = true; });
      status.hidden = false;
      status.textContent = 'ক্রম সংরক্ষণ হচ্ছে…';
      try {
        const data = await categoryRequest('/reorder', 'PUT', { order, previous_order: previousOrder });
        if (!data.ok) throw new Error(categoryError());
        if (generation === getGeneration()) await show('services');
      } catch (error) {
        if (generation === getGeneration() && error.code === 'CATEGORY_ORDER_CHANGED') {
          await show('services');
          const current = document.getElementById('admCategoryStatus');
          if (current) { current.hidden = false; current.textContent = error.message; }
        } else if (generation === getGeneration()) {
          status.textContent = error.message || categoryError();
        }
      } finally {
        categoryOrderSaving = false;
        buttons.forEach(button => { button.disabled = false; });
      }
    },
  };
};
