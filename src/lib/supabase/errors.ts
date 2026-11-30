function asRecord(error: unknown): Record<string, unknown> | null {
  if (error && typeof error === "object") return error as Record<string, unknown>;
  return null;
}

function readString(value: unknown) {
  return typeof value === "string" && value.trim() ? value.trim() : "";
}

export function getSupabaseErrorMessage(error: unknown) {
  const record = asRecord(error);
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : readString(record?.message);

  const cause =
    error instanceof Error && error.cause instanceof Error
      ? error.cause.message
      : "";

  const details = readString(record?.details);
  const hint = readString(record?.hint);
  const code = readString(record?.code);
  const combined = [message, details, hint, cause, code].filter(Boolean).join(" — ");

  if (
    combined.includes("ENOTFOUND") ||
    combined.includes("tenant/user") ||
    combined.includes("not found")
  ) {
    return "مشروع Supabase غير موجود أو متوقف. افتح supabase.com/dashboard وتأكد أن المشروع شغال، ثم حدّث NEXT_PUBLIC_SUPABASE_URL والمفتاح في Vercel وأعد النشر.";
  }

  if (
    /jwt|pgrst301|invalid claim|expired token|not authenticated/i.test(`${combined} ${code}`)
  ) {
    return "انتهت جلسة الدخول على هذا المتصفح. اخرج وادخل مرة أخرى، ولو فضلت المشكلة امسح بيانات الموقع من إعدادات كروم ثم ادخل تاني.";
  }

  if (
    message.includes("fetch failed") ||
    message.includes("Failed to fetch") ||
    message.includes("NetworkError") ||
    message.includes("Load failed") ||
    /failed to fetch|networkerror|load failed/i.test(combined)
  ) {
    return "تعذر الاتصال بـ Supabase من هذا المتصفح. جرّب وضع التصفح المتخفي أو عطّل الإضافات (AdBlock/VPN)، أو امسح بيانات الموقع في كروم.";
  }

  return combined || "حدث خطأ غير متوقع أثناء الاتصال بـ Supabase.";
}

export async function checkSupabaseReachable(url: string, key: string) {
  try {
    const response = await fetch(`${url.replace(/\/$/, "")}/auth/v1/health`, {
      headers: { apikey: key },
    });
    if (response.ok) return { ok: true as const };

    let body = "";
    try {
      body = (await response.text()).slice(0, 400);
    } catch {
      body = "";
    }

    if (response.status === 402) {
      const quota = /exceed/i.test(body);
      const overdue = /overdue|payment/i.test(body);
      if (overdue) {
        return {
          ok: false as const,
          message:
            "مشروع قاعدة البيانات متوقف بسبب فاتورة مستحقة. افتح supabase.com/dashboard ثم Billing وادفع أو حدّث البطاقة. البيانات موجودة ومش اتمسحت.",
        };
      }
      if (quota) {
        return {
          ok: false as const,
          message:
            "مشروع قاعدة البيانات متوقف لأنه تجاوز حد الخطة (حجم أو ترافيك). افتح supabase.com/dashboard ثم Billing وUsage: Upgrade أو انتظر بداية الدورة الجديدة. البيانات موجودة ومش اتمسحت.",
        };
      }
      return {
        ok: false as const,
        message:
          "مشروع قاعدة البيانات متوقف مؤقتاً (حد استخدام أو فاتورة). افتح supabase.com/dashboard وتأكد أن المشروع Active، ثم راجع Billing. البيانات موجودة ومش اتمسحت.",
      };
    }

    if (response.status === 540) {
      return {
        ok: false as const,
        message:
          "مشروع قاعدة البيانات متوقف (Paused). افتح supabase.com/dashboard واضغط Restore / Unpause ثم انتظر دقيقة وأعد تحميل الصفحة.",
      };
    }

    return {
      ok: false as const,
      message: `تعذر الاتصال بقاعدة البيانات (حالة ${response.status}). تحقق من المشروع في supabase.com/dashboard.`,
    };
  } catch (error) {
    return { ok: false as const, message: getSupabaseErrorMessage(error) };
  }
}
