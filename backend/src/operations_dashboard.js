export function operationsDashboardHtml() {
  return `<!doctype html>
<html lang="ar" dir="rtl">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>NetCards Operations Dashboard</title>
<style>
:root{font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#172033;background:#f4f6fa}body{margin:0}.wrap{max-width:1180px;margin:auto;padding:24px}.top{display:flex;gap:12px;align-items:end;flex-wrap:wrap;background:#fff;padding:18px;border-radius:14px;box-shadow:0 2px 10px #18233a12}.top h1{margin:0 0 12px;font-size:24px;flex:1}.top label{display:flex;flex-direction:column;gap:6px;font-size:13px}.top input{padding:10px;border:1px solid #ccd3df;border-radius:8px;min-width:260px}.button{padding:10px 16px;border:0;border-radius:8px;background:#1f5eff;color:white;cursor:pointer}.muted{color:#68748a;font-size:13px}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:12px;margin:18px 0}.card{background:#fff;border-radius:12px;padding:16px;box-shadow:0 2px 8px #18233a0c}.card strong{display:block;font-size:28px;margin-top:6px}.danger{color:#b42318}.good{color:#067647}.section{background:#fff;border-radius:12px;padding:16px;margin:16px 0;overflow:auto}.section h2{font-size:18px;margin:0 0 12px}table{width:100%;border-collapse:collapse;font-size:13px}th,td{text-align:right;padding:9px;border-bottom:1px solid #edf0f5;white-space:nowrap}th{color:#68748a}.error{background:#fff1f0;color:#b42318;padding:10px;border-radius:8px;display:none;margin-top:12px}
</style>
</head>
<body><main class="wrap">
<section class="top"><h1>لوحة عمليات NetCards</h1><label>Bearer Secret<input id="token" type="password" autocomplete="off" placeholder="أدخل السر محليًا فقط"></label><button class="button" id="refresh">تحديث</button><span class="muted" id="updated">لم يتم التحميل</span></section>
<div id="error" class="error"></div>
<section class="grid" id="cards"></section>
<section class="section"><h2>آخر الرسائل</h2><table><thead><tr><th>النوع</th><th>الحالة</th><th>نتيجة الإرسال</th><th>إعادة المحاولة</th><th>المحاولات</th><th>Lease</th><th>آخر خطأ</th><th>المحاولة القادمة</th><th>Dead-letter</th><th>التحديث</th></tr></thead><tbody id="messages"></tbody></table></section>
<section class="section"><h2>آخر حالات الفشل</h2><table><thead><tr><th>المحاولة</th><th>النوع</th><th>الحالة</th><th>الرمز</th><th>الوقت</th></tr></thead><tbody id="failures"></tbody></table></section>
</main>
<script>
const token=document.getElementById('token');
const errorBox=document.getElementById('error');
const esc=(v)=>String(v??'').replace(/[&<>"']/g,(c)=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function showError(message){errorBox.textContent=message;errorBox.style.display=message?'block':'none'}
function render(data){
 const q=data.queue||{}; const a=data.attempts||{};
 const cards=[['كل الرسائل',q.total_messages],['قيد الانتظار',q.pending_messages],['فاشلة',q.failed_messages,'danger'],['نتيجة غير مؤكدة',q.uncertain_messages,'danger'],['Dead-letter',q.dead_letter_messages,'danger'],['مكتملة',q.completed_messages,'good'],['Leases نشطة',q.active_leases],['Leases منتهية',q.expired_leases,'danger'],['محاولات 24 ساعة',a.attempts_24h],['فشل 24 ساعة',a.failed_attempts_24h,'danger']];
 document.getElementById('cards').innerHTML=cards.map(([label,value,cls])=>'<div class="card"><span class="muted">'+esc(label)+'</span><strong class="'+(cls||'')+'">'+esc(value)+'</strong></div>').join('');
 document.getElementById('messages').innerHTML=(data.recentMessages||[]).map(m=>'<tr><td>'+esc(m.kind)+'</td><td>'+esc(m.status)+'</td><td class=\"danger\">'+esc(m.delivery_uncertain?'غير مؤكدة — مراجعة مطلوبة':'—')+'</td><td>'+esc(m.retryable?'مسموحة':'متوقفة')+'</td><td>'+esc(m.attempts)+'</td><td>'+esc(m.hasActiveLease?'نشط':(m.leaseExpiresAt?'منتهي':'—'))+'</td><td>'+esc(m.last_error)+'</td><td>'+esc(m.next_attempt_at||'—')+'</td><td>'+esc(m.isDeadLetter?'معزولة نهائيًا':'—')+'</td><td>'+esc(m.updated_at)+'</td></tr>').join('')||'<tr><td colspan="10">لا توجد رسائل</td></tr>';
 document.getElementById('failures').innerHTML=(data.recentFailures||[]).map(a=>'<tr><td>'+esc(a.attempt_no)+'</td><td>'+esc(a.kind)+'</td><td>'+esc(a.status)+'</td><td>'+esc(a.error_code)+'</td><td>'+esc(a.created_at)+'</td></tr>').join('')||'<tr><td colspan="5">لا توجد حالات فشل</td></tr>';
 document.getElementById('updated').textContent='آخر تحديث: '+data.generatedAt;
}
async function refresh(){showError('');try{const value=token.value.trim();if(!value){showError('أدخل Bearer Secret محليًا لتحميل البيانات.');return}const response=await fetch('/api/admin/operations/summary',{headers:{Authorization:'Bearer '+value}});if(!response.ok)throw new Error('فشل التحميل: HTTP '+response.status);render(await response.json())}catch(error){showError(error.message)}}
document.getElementById('refresh').addEventListener('click',refresh);
</script></body></html>`;
}
