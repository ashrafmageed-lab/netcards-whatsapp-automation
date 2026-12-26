# NetCards WhatsApp Automation

تطوير مستقل لإضافة الصرف الآلي لكروت الإنترنت عبر **WhatsApp Business Cloud API الرسمية** إلى نظام NetCards، مع خادم مركزي متوافق مع **Cloudflare Workers + D1**.

## الحالة الحالية

- **الـBackend (`backend/`)**: اكتملت المراحل التأسيسية `1–6` ومراحل التدقيق والتطوير **A (`A1–A3`)** و**B (`B1–B3`)** و**C (`C1–C2`)** و**E1–E3** على فرع العمل (`schema_version = 4`).
- **التحقق الآلي**: 77 اختبار Node + 5 اختبارات SQLite/تزامن/Backoff/مراقبة + فحص صياغة + اختبار استعادة نسخة احتياطية مشفّرة (`scripts/restore_drill.py`) + خط CI في `.github/workflows/backend-ci.yml`.
- **غير مفعّل إنتاجيًا**: الإرسال الفعلي معطّل افتراضيًا (`WHATSAPP_SEND_ENABLED=false`)، ولم يتم بعد ربط Cloudflare D1 الحي أو أسرار Meta أو تطبيق `android/` (المرحلة D).
- المستودع المرجعي `ashrafmageed-lab/NetCards` يبقى مرجعًا للقراءة فقط ولا يُعدّل مباشرة.

## الوثائق الأساسية

- [البرومبت التنفيذي المستكمل بعد التدقيق](CONTINUATION_PROMPT_AR.md)
- [البرومبت التنفيذي الرئيسي](MASTER_PROMPT_AR.md)
- [خطة المشروع والأدوار والصلاحيات](PROJECT_PLAN_AR.md)
- [حالة التنفيذ التفصيلية للـBackend](PHASE_1_STATUS_AR.md)
- [مرجع واجهات الـAPI](docs/api/BACKEND_API_AR.md)
- [القرارات المعمارية (ADR)](docs/adr/0001-architecture-decisions.md)
- [دليل الحوادث والتراجع والنسخ الاحتياطي](docs/runbooks/INCIDENTS_AND_ROLLBACK_AR.md)
- [سياسة الأمان](SECURITY.md)

## تشغيل الاختبارات محليًا

```bash
cd backend
npm test
npm run test:concurrency
npm run test:queue
npm run test:retry
npm run test:backoff
npm run test:operations
npm run check
cd ..
python3 scripts/restore_drill.py
```

## المبادئ

- WhatsApp Business Cloud API الرسمية فقط.
- لا أسرار أو كلمات مرور كروت صريحة داخل Git أو APK أو Logs.
- فصل معاملة حجز/إصدار الكارت عن استدعاء Meta الشبكي.
- لا إعادة تلقائية للكارت إلى المخزون عند فشل الإرسال.
- كل تغيير عبر فرع قصير + Pull Request + نجاح CI.
- لا صرف حقيقي أو تفعيل `production` دون موافقة مالك المشروع.

## البيئات

- `development` / `test`: اختبارات آلية وبيانات وهمية.
- `staging`: رقم واتساب ومخزون اختبار غير حرج.
- `production`: لا يفعّل إلا بعد اجتياز بوابة Go/No-Go وموافقة مالك المشروع.
