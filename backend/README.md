

## الحماية في Webhook

التحقق من `X-Hub-Signature-256` إلزامي افتراضيًا. لا يُسمح بالطلبات غير الموقعة إلا عند ضبط `ALLOW_UNSIGNED_WEBHOOKS=true` في بيئة تطوير محلية معزولة، ولا يجوز ضبطه في staging أو production.
