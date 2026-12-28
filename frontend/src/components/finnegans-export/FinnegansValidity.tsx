/** Vigencia de una fila del archivo ("DD/MM/AAAA"): desde arriba y "al …" debajo, sin cortar las fechas. */
export function FinnegansValidity({ from, to }: { from: string; to: string }) {
  if (!from && !to) return <>-</>;
  if (!to || from === to) return <span className="finnegans-nowrap">{from || to}</span>;
  return (
    <>
      <span className="finnegans-nowrap">{from || "-"}</span>
      <span className="table-sub finnegans-nowrap">al {to}</span>
    </>
  );
}
