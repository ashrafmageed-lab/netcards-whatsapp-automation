# NetCards WhatsApp Backend

هذا Backend متوافق مع Cloudflare Workers وCloudflare D1. المرحلة الحالية تدير أحداث WhatsApp والعملاء والجلسات، وتنشئ الطلبات وتحجز الكروت ذريًا، وتؤكد الإصدار الداخلي، وتجهز طابورًا آمنًا لرسائل النص والصورة، وتوفر مراقبة تشغيلية ولوحة Dashboard محمية. لا يتم استدعاء WhatsApp Cloud API فعليًا بعد.

## المسارات

يقدم `GET /health` فحص الخدمة، و`GET /webhooks/whatsapp` للتحقق من Meta، و`POST /webhooks/whatsapp` لتسجيل الحدث ومنع التكرار وتحديث العميل والجلسة. كما يقدم `GET /api/admin/categories` و`GET /api/admin/inventory` للقراءة الإدارية، و`POST /api/admin/orders/reserve` للحجز، و`POST /api/admin/orders/confirm` للتأكيد، و`POST /api/admin/outbound/claim` لمطالبة رسالة، و`POST /api/admin/outbound/result` لتسجيل نتيجة المحاولة. جميع مسارات الإدارة تتطلب Bearer Secret.

## المراقبة ولوحة العمليات

تتوفر صفحة `GET /admin/operations` كواجهة HTML عربية RTL لا تتضمن أي Secret أو Token، وتطلب من المشغّل Bearer Secret محليًا في المتصفح ثم تستدعي الواجهات المحمية. توفر `GET /api/admin/operations/summary` مؤشرات الطابور والمحاولات والطلبات وآخر حالات الفشل، بينما توفر `GET /api/admin/operations/messages` قائمة الرسائل مع مرشحي `status` و`kind`، وتوفر `GET /api/admin/operations/attempts` سجل المحاولات مع مرشح `status`. جميع بيانات التشغيل لا تُعرض دون Bearer Secret، ولا تُعاد قيمة `lease_token` في نتائج الرسائل.

## طابور النص والصورة

عند تأكيد طلب وتحويله إلى `ISSUED`، ينشئ النظام بشكل idempotent رسالتين في `outbound_messages`: واحدة `CUSTOMER_TEXT` وأخرى `CUSTOMER_IMAGE`، وكلتاهما بحالة `PENDING`. توجد فهرسة فريدة تمنع إنشاء أكثر من رسالة من النوع نفسه للطلب نفسه.

تقوم المطالبة بتحديث الرسالة شرطيًا وتمنحها `lease_token` لمدة خمس دقائق، وتزيد عداد المحاولات وتسجل صفًا immutable في `outbound_attempts` بحالة `CLAIMED`. لا يستطيع عامل آخر مطالبة الرسالة أثناء صلاحية الـLease، ويستطيع عامل جديد إعادة المطالبة بعد انتهائه. لا يحتوي رد المطالبة على كلمة مرور الكارت أو `password_ciphertext`.

بعد تنفيذ الإرسال خارج هذا Backend، يسجل العامل النتيجة عبر `/api/admin/outbound/result` باستخدام الـLease نفسه. النتيجة `SENT` تتطلب `providerMessageId`، والنتيجة `FAILED` تحفظ رمز الخطأ ورسالة محدودة الطول وتترك الرسالة قابلة لإعادة المطالبة. عند انتهاء Lease دون نتيجة، يحول العامل التالي المحاولة القديمة تلقائيًا إلى `FAILED/LEASE_EXPIRED` قبل إنشاء محاولة جديدة. الـLease القديم أو المحاولة المكتملة يعيدان `409` ولا يسمحان بتحديث الحالة مرة أخرى.

## الحالات والاعتمادية

يظل فشل الإرسال ظاهرًا في `outbound_messages.status` ولا يعيد الكارت تلقائيًا إلى المخزون. عملية التأكيد والحالتان `SENT` و`FAILED` منفصلة عن استدعاء Meta، لذلك لا يوجد استدعاء خارجي داخل معاملة قاعدة البيانات. لا يتم الإرسال الفعلي أو فك تشفير كلمة المرور في هذه المرحلة.

التحقق من `X-Hub-Signature-256` إلزامي افتراضيًا. لا يُسمح بالطلبات غير الموقعة إلا عند ضبط `ALLOW_UNSIGNED_WEBHOOKS=true` في بيئة تطوير محلية معزولة، ولا يجوز ضبطه في staging أو production. لا توضع أسرار Meta أو كلمات مرور الكروت في Git أو السجلات، ولم يتم تثبيت Wrangler أو ربط Cloudflare أو WhatsApp فعليًا بعد.

## الاختبارات

شغّل `npm test` لاختبارات التطبيع والأمان والمسارات والمحادثة والحجز والتأكيد والتحقق من مدخلات الطابور ولوحة العمليات. شغّل `npm run test:concurrency` لاختبار تنافس الحجز والتأكيد، و`npm run test:queue` لاختبار مطالبة رسالة واحدة وتسجيل محاولة واحدة ونتيجة `SENT` تحت التزامن، و`npm run test:retry` لاختبار ثلاث حالات فشل، وانتهاء Lease، ورفض النتائج المتأخرة، ثم النجاح في المحاولة الرابعة. شغّل `npm run test:operations` لاختبار عدادات الرسائل وLeases والمحاولات والفشل على SQLite ببيانات مزروعة، ثم `npm run check` لفحص صياغة ملفات JavaScript.
