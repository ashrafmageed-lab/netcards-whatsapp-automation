export function operationsDashboardHtml() {
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NetCards Operations Dashboard</title>
<style>
:root{font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#172033;background:#f4f6fa}body{margin:0}.wrap{max-width:1240px;margin:auto;padding:24px}.top{display:flex;gap:12px;align-items:end;flex-wrap:wrap;background:#fff;padding:18px;border-radius:14px;box-shadow:0 2px 10px #18233a12}.top h1{margin:0 0 8px;font-size:24px;flex:1 1 100%}.top label{display:flex;flex-direction:column;gap:6px;font-size:13px}.top input,.filters select{padding:10px;border:1px solid #ccd3df;border-radius:8px;background:#fff}.top input{min-width:260px}.button{padding:10px 16px;border:0;border-radius:8px;background:#1f5eff;color:white;cursor:pointer}.button.secondary{background:#475467}.button.retry{background:#b42318;padding:6px 10px;font-size:12px}.muted{color:#68748a;font-size:13px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(145px,1fr));gap:12px;margin:18px 0}.card{background:#fff;border-radius:12px;padding:16px;box-shadow:0 2px 8px #18233a0c}.card strong{display:block;font-size:28px;margin-top:6px}.danger{color:#b42318}.good{color:#067647}.warn{color:#b54708}.section{background:#fff;border-radius:12px;padding:16px;margin:16px 0;overflow:auto}.section h2{font-size:18px;margin:0 0 12px}.filters{display:flex;gap:10px;flex-wrap:wrap;align-items:center;margin-bottom:12px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:right;padding:9px;border-bottom:1px solid #edf0f5;white-space:nowrap}th{color:#68748a}.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;background:#edf0f5}.badge.dead{background:#fee4e2;color:#b42318}.error{background:#fff1f0;color:#b42318;padding:10px;border-radius:8px;display:none;margin-top:12px}.info{background:#ecfdf3;color:#067647;padding:10px;border-radius:8px;display:none;margin-top:12px}
</style>
</head>
<body><main class="wrap">
<section class="top">
  <h1>لوحة عمليات NetCards</h1>
  <label>Bearer Secret<input id="token" type="password" autocomplete="off" placeholder="أدخل السر محليًا فقط"></label>
  <button class="button" id="refresh">تحديث</button>
  <span class="muted" id="updated">لم يتم التحميل</span>
</section>
<div id="error" class="error"></div>
<div id="info" class="info"></div>
<section class="grid" id="cards"></section>
<section class="section">
  <h2>الرسائل الصادرة</h2>
  <div class="filters">
    <select id="filterStatus"><option value="">كل الحالات</option><option value="PENDING">PENDING</option><option value="FAILED">FAILED</option><option value="SENT">SENT</option><option value="DELIVERED">DELIVERED</option><option value="READ">READ</option></select>
    <select id="filterKind"><option value="">كل الأنواع</option><option value="CUSTOMER_TEXT">CUSTOMER_TEXT</option><option value="CUSTOMER_IMAGE">CUSTOMER_IMAGE</option><option value="ADMIN_NOTIFICATION">ADMIN_NOTIFICATION</option></select>
    <label class="muted"><input type="checkbox" id="filterDead"> Dead-letter فقط</label>
    <button class="button secondary" id="applyFilters">تطبيق</button>
  </div>
  <table><thead><tr><th>المعرف</th><th>النوع</th><th>الحالة</th><th>المحاولات</th><th>Dead-letter</th><th>Lease</th><th>المحاولة القادمة</th><th>آخر خطأ</th><th>إجراء</th></tr></thead><tbody id="messages"></tbody></table>
</section>
<section class="section">
  <h2>سجل المحاولات</h2>
  <div class="filters">
    <select id="filterAttemptStatus"><option value="">كل الحالات</option><option value="CLAIMED">CLAIMED</option><option value="SENT">SENT</option><option value="FAILED">FAILED</option></select>
    <button class="button secondary" id="applyAttemptFilters">تصفية المحاولات</button>
  </div>
  <table><thead><tr><th>الرسالة</th><th>المحاولة</th><th>النوع</th><th>الحالة</th><th>الرمز</th><th>الوقت</th></tr></thead><tbody id="attempts"></tbody></table>
</section>
</main>
<script>
const token=document.getElementById('token');
const errorBox=document.getElementById('error');
const infoBox=document.getElementById('info');
const esc=(v)=>String(v??'').replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function showError(message){errorBox.textContent=message;errorBox.style.display=message?'block':'none';if(message)infoBox.style.display='none'}
function showInfo(message){infoBox.textContent=message;infoBox.style.display=message?'block':'none';if(message)errorBox.style.display='none'}
function authHeaders(extra){const value=token.value.trim();if(!value)throw new Error('أدخل Bearer Secret محليًا لتحميل البيانات.');return Object.assign({Authorization:'Bearer '+value},extra||{})}
async function apiGet(path){const response=await fetch(path,{headers:authHeaders()});if(!response.ok)throw new Error('فشل التحميل: HTTP '+response.status);return response.json()}
function renderSummary(data){
 const q=data.queue||{}; const a=data.attempts||{};
 const cards=[['كل الرسائل',q.total_messages],['قيد الانتظار',q.pending_messages],['فاشلة',q.failed_messages,'danger'],['Dead-letter',q.dead_letter_messages||0,'danger'],['مكتملة',q.completed_messages,'good'],['Leases نشطة',q.active_leases],['Leases منتهية',q.expired_leases,'warn'],['محاولات 24 ساعة',a.attempts_24h],['فشل 24 ساعة',a.failed_attempts_24h,'danger']];
 document.getElementById('cards').innerHTML=cards.map(([label,value,cls])=>'<div class="card"><span class="muted">'+esc(label)+'</span><strong class="'+(cls||'')+'">'+esc(value)+'</strong></div>').join('');
 document.getElementById('updated').textContent='آخر تحديث: '+data.generatedAt;
}
function renderMessages(list){
 document.getElementById('messages').innerHTML=(list||[]).map(m=>{
  const isDead=Boolean(m.dead_lettered_at||m.isDeadLetter);
  const action=isDead?'<button class="button retry" data-retry="'+esc(m.id)+'">إعادة جدولة</button>':'—';
  const lease=m.hasActiveLease?'نشط':(m.lease_expires_at||m.leaseExpiresAt?'منتهي':'—');
  return '<tr><td>'+esc(m.id)+'</td><td>'+esc(m.kind)+'</td><td>'+esc(m.status)+'</td><td>'+esc(m.attempts)+'/'+esc(m.max_attempts??'—')+'</td><td>'+(isDead?'<span class="badge dead">نعم</span>':'لا')+'</td><td>'+esc(lease)+'</td><td>'+esc(m.next_attempt_at||'—')+'</td><td>'+esc(m.last_error||'—')+'</td><td>'+action+'</td></tr>';
 }).join('')||'<tr><td colspan="9">لا توجد رسائل</td></tr>';
 document.querySelectorAll('[data-retry]').forEach(btn=>btn.addEventListener('click',()=>retryMessage(btn.getAttribute('data-retry'))));
}
function renderAttempts(list){
 document.getElementById('attempts').innerHTML=(list||[]).map(a=>'<tr><td>'+esc(a.outbound_message_id)+'</td><td>'+esc(a.attempt_no)+'</td><td>'+esc(a.kind)+'</td><td>'+esc(a.status)+'</td><td>'+esc(a.error_code||'—')+'</td><td>'+esc(a.created_at)+'</td></tr>').join('')||'<tr><td colspan="6">لا توجد محاولات</td></tr>';
}
async function loadMessages(){
 const params=new URLSearchParams({limit:'50'});
 const status=document.getElementById('filterStatus').value;
 const kind=document.getElementById('filterKind').value;
 const dead=document.getElementById('filterDead').checked;
 if(status)params.set('status',status);
 if(kind)params.set('kind',kind);
 if(dead)params.set('deadLetter','true');
 const data=await apiGet('/api/admin/operations/messages?'+params.toString());
 renderMessages(data.messages);
}
async function loadAttempts(){
 const params=new URLSearchParams({limit:'50'});
 const status=document.getElementById('filterAttemptStatus').value;
 if(status)params.set('status',status);
 const data=await apiGet('/api/admin/operations/attempts?'+params.toString());
 renderAttempts(data.attempts);
}
async function retryMessage(id){
 showError('');
 try{
  const response=await fetch('/api/admin/operations/messages/retry',{method:'POST',headers:authHeaders({'content-type':'application/json'}),body:JSON.stringify({outboundMessageId:id,extraAttempts:1})});
  if(!response.ok)throw new Error('فشلت إعادة الجدولة: HTTP '+response.status);
  showInfo('تمت إعادة جدولة الرسالة '+id+' دون إعادة الكارت إلى المخزون.');
  await refresh();
 }catch(error){showError(error.message)}
}
async function refresh(){
 showError('');
 try{
  const summary=await apiGet('/api/admin/operations/summary');
  renderSummary(summary);
  await Promise.all([loadMessages(),loadAttempts()]);
 }catch(error){showError(error.message)}
}
document.getElementById('refresh').addEventListener('click',refresh);
document.getElementById('applyFilters').addEventListener('click',()=>loadMessages().catch(e=>showError(e.message)));
document.getElementById('applyAttemptFilters').addEventListener('click',()=>loadAttempts().catch(e=>showError(e.message)));
</script></body></html>`;
}
