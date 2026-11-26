/** Account icon names. The app draws them (latte_finance_mobile/src/lib/accountIcons.ts); keep the two lists in step. */
export const ACCOUNT_ICONS = ["cash", "card", "coins", "money_bag", "dollar", "wallet", "bank", "piggy", "safe", "phone", "chart", "gold", "shield", "house", "car", "plane", "education", "briefcase", "gift", "cart"] as const;

export const isAccountIcon = (v: unknown): v is (typeof ACCOUNT_ICONS)[number] => ACCOUNT_ICONS.some((i) => i === v);

/** SQL for the icon of `app_financial_account a`: the picked one, else the default for its type. */
export const ACCOUNT_ICON_SQL = "COALESCE(a.icon, CASE a.type WHEN 'credit_card' THEN 'card' WHEN 'saving_account' THEN 'money_bag' ELSE 'cash' END)";
