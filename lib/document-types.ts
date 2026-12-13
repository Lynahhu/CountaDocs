export type DocumentTypeColor = "teal" | "blue" | "violet" | "amber";

export type DocumentTypeOption = {
  value: string;
  label: string;
  description?: string;
  color?: DocumentTypeColor;
  isDefault?: boolean;
};

export const documentTypeColors: DocumentTypeColor[] = ["teal", "blue", "violet", "amber"];

export const defaultDocumentTypes: DocumentTypeOption[] = [
  { value: "bank_statements", label: "Bank Statements", description: "Monthly bank account statements and transaction summaries.", color: "teal", isDefault: true },
  { value: "invoices", label: "Invoices", description: "Sales invoices, supplier bills, and credit notes.", color: "blue", isDefault: true },
  { value: "tax_forms", label: "Tax Forms", description: "Tax declarations, filings, and official tax notices.", color: "violet", isDefault: true },
  { value: "payroll", label: "Payroll", description: "Employee payslips, timesheets, and social contributions.", color: "amber", isDefault: true },
  { value: "receipts", label: "Receipts", description: "Expense receipts, proof of payment, and petty cash.", color: "teal", isDefault: true },
  { value: "other", label: "Other", description: "Additional supporting documents and miscellaneous files.", color: "blue", isDefault: true },
];

export function createDocumentTypeValue(label: string, existing: DocumentTypeOption[]) {
  const asciiSlug = label
    .trim()
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
  const base = asciiSlug || "custom_type";
  if (!existing.some((item) => item.value === base)) return base;
  let suffix = 2;
  while (existing.some((item) => item.value === `${base}_${suffix}`)) suffix += 1;
  return `${base}_${suffix}`;
}

export function parseDocumentTypeOptions(value: unknown): DocumentTypeOption[] | null {
  if (!Array.isArray(value)) return null;
  const options: DocumentTypeOption[] = [];
  for (const [index, item] of value.entries()) {
    if (!item || typeof item !== "object") return null;
    const record = item as Record<string, unknown>;
    if (
      typeof record.value !== "string"
      || !/^[a-z0-9]+(?:_[a-z0-9]+)*$/.test(record.value)
      || typeof record.label !== "string"
      || !record.label.trim()
    ) return null;
    const defaultType = defaultDocumentTypes.find((option) => option.value === record.value);
    const color = record.color;
    options.push({
      value: record.value,
      label: record.label.trim(),
      ...(typeof record.description === "string" && record.description
        ? { description: record.description }
        : defaultType?.description
          ? { description: defaultType.description }
          : {}),
      color: color === "teal" || color === "blue" || color === "violet" || color === "amber"
        ? color
        : defaultType?.color ?? documentTypeColors[index % documentTypeColors.length],
      ...(defaultType ? { isDefault: true } : {}),
    });
  }
  return options;
}
