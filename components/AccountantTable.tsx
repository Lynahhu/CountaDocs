"use client";

import type { ReactNode } from "react";

export type AccTableColumnAlign = "left" | "center" | "right";

export interface AccTableColumn {
  key: string;
  label: string;
  align?: AccTableColumnAlign;
  width?: string;
}

export interface AccTableRow {
  [key: string]: string | ReactNode;
}

export interface AccTableProps {
  columns: AccTableColumn[];
  rows: AccTableRow[];
  title?: string;
  subtitle?: string;
  footer?: ReactNode;
  className?: string;
  emptyMessage?: string;
}

function cellAlignClass(align?: AccTableColumnAlign) {
  switch (align) {
    case "center":
      return "acc-table-cell--center";
    case "right":
      return "acc-table-cell--right";
    default:
      return "acc-table-cell--left";
  }
}

function gridTemplate(columns: AccTableColumn[]) {
  return columns
    .map((column) => (column.width ? column.width : "minmax(0, 1fr)"))
    .join(" ");
}

export default function AccountantTable({
  columns,
  rows,
  title,
  subtitle,
  footer,
  className,
  emptyMessage = "No records found.",
}: AccTableProps) {
  const columnsStyle = { display: "grid", gridTemplateColumns: gridTemplate(columns) };

  return (
    <section className={`acc-table${className ? ` ${className}` : ""}`}>
      {(title || subtitle) && (
        <header className="acc-table-header">
          {title && <h3 className="acc-table-title">{title}</h3>}
          {subtitle && <p className="acc-table-subtitle">{subtitle}</p>}
        </header>
      )}

      <div className="acc-table-body">
        {rows.length > 0 ? (
          <>
            <div className="acc-table-headrow" style={columnsStyle}>
              {columns.map((column) => (
                <div
                  key={column.key}
                  className={`acc-table-headcell ${cellAlignClass(column.align)}`}
                >
                  {column.label}
                </div>
              ))}
            </div>
            {rows.map((row, rowIndex) => (
              <div
                key={String(row.id ?? rowIndex)}
                className="acc-table-row"
                style={columnsStyle}
              >
                {columns.map((column) => (
                  <div
                    key={column.key}
                    className={`acc-table-cell ${cellAlignClass(column.align)}`}
                  >
                    {typeof row[column.key] === "string" ? (
                      row[column.key]
                    ) : (
                      row[column.key]
                    )}
                  </div>
                ))}
              </div>
            ))}
          </>
        ) : (
          <div className="acc-table-empty">{emptyMessage}</div>
        )}
      </div>

      {footer && <footer className="acc-table-footer">{footer}</footer>}
    </section>
  );
}
 \