import PDFDocument from "pdfkit";
import { fileURLToPath } from "node:url";
import type { BillingDetails } from "@aires/shared";

const logo = fileURLToPath(new URL("../../../web/public/branding/att.png", import.meta.url));
const money = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" });
const quantity = new Intl.NumberFormat("pt-BR", { maximumFractionDigits: 3 });
const date = new Intl.DateTimeFormat("pt-BR", { timeZone: "America/Sao_Paulo" });
const classifications = {
  measurement: "Medição de serviços",
  contract_charge: "Cobrança contratual",
  additional: "Cobrança adicional",
};
const formatDate = (ymd: string) => ymd.split("-").reverse().join("/");

export async function renderBillingPdf(data: BillingDetails, number: number, timestamp: string) {
  const pdf = new PDFDocument({
    size: "A4",
    margin: 44,
    bufferPages: true,
    info: {
      Title: `Faturamento de serviços ${number}`,
      Author: data.organizationName,
      CreationDate: new Date(timestamp),
      ModDate: new Date(timestamp),
    },
  });
  const buffer = new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    pdf.on("data", (chunk: Buffer) => chunks.push(chunk));
    pdf.on("end", () => resolve(Buffer.concat(chunks)));
    pdf.on("error", reject);
  });
  const charcoal = "#303236";
  const orange = "#f4510b";
  const width = 507;
  const left = 44;
  const columns = [
    { x: 54, width: 207, align: "left" },
    { x: 268, width: 78, align: "right" },
    { x: 352, width: 89, align: "right" },
    { x: 447, width: 94, align: "right" },
  ] as const;
  const heading = (first: boolean) => {
    pdf
      .fillColor(charcoal)
      .font("Helvetica-Bold")
      .fontSize(first ? 21 : 14);
    pdf.text("Faturamento de serviços", left, 47, { width: 375 });
    pdf
      .font("Helvetica")
      .fontSize(10)
      .text(`Nº ${number}   •   ${date.format(new Date(timestamp))}`, left, first ? 77 : 67);
    if (first) pdf.image(logo, 428, 12, { width: 123 });
    pdf.rect(left, first ? 104 : 88, width, 2).fill(orange);
  };
  heading(true);
  const details = [
    ["Empresa", data.organizationName],
    ["CNPJ", data.issuerTaxId],
    ["Endereço", data.issuerAddress],
    ["Telefone", data.issuerPhone],
    ["Contratante", [data.clientName, data.clientAddress].filter(Boolean).join(" · ")],
    ["Obra", [data.projectName, data.projectAddress].filter(Boolean).join(" · ")],
    ["Contrato", data.contractName],
    ["Classificação", classifications[data.classification]],
    [
      "Período",
      data.fromDate && data.toDate
        ? `${formatDate(data.fromDate)} a ${formatDate(data.toDate)}`
        : data.fromDate
          ? `A partir de ${formatDate(data.fromDate)}`
          : data.toDate
            ? `Até ${formatDate(data.toDate)}`
            : null,
    ],
  ];
  let y = 121;
  for (const [label, value] of details) {
    if (!value || !label) continue;
    pdf.fillColor(charcoal).font("Helvetica-Bold").fontSize(9).text(label, left, y, { width: 85 });
    pdf.font("Helvetica").fontSize(10).text(value, 134, y, { width: 417, lineGap: 2 });
    y = Math.max(y + 15, pdf.y + 5);
  }
  y += 13;
  const tableHeader = () => {
    pdf.rect(left, y, width, 25).fill(charcoal);
    pdf.fillColor("white").font("Helvetica-Bold").fontSize(9);
    ["Serviço executado", "Quantidade", "Valor unitário", "Total"].forEach((label, i) => {
      const col = columns[i]!;
      pdf.text(label, col.x, y + 8, { width: col.width, align: col.align, lineBreak: false });
    });
    y += 25;
  };
  const newPage = () => {
    pdf.addPage();
    heading(false);
    y = 105;
  };
  tableHeader();
  data.items.forEach((item, index) => {
    const description = item.description.toLocaleUpperCase("pt-BR");
    pdf.font("Helvetica").fontSize(10);
    const height = Math.max(
      26,
      pdf.heightOfString(description, { width: columns[0].width }) + 16,
    );
    if (y + height + (index === data.items.length - 1 ? 52 : 0) > 748) {
      newPage();
      tableHeader();
    }
    if (index % 2 === 0) pdf.rect(left, y, width, height).fill("#f4f3f0");
    pdf.fillColor(charcoal);
    const cells = [
      description,
      item.quantity === null ? "—" : `${quantity.format(Number(item.quantity))} ${item.unit}`,
      item.unitPriceCents === null ? "—" : money.format(item.unitPriceCents / 100),
      money.format(item.totalCents / 100),
    ];
    cells.forEach((value, i) => {
      const col = columns[i]!;
      pdf.text(value, col.x, y + 8, { width: col.width, align: col.align, lineBreak: i === 0 });
    });
    y += height;
  });
  pdf.rect(left, y + 12, width, 33).fill("#f4f3f0");
  pdf.rect(left, y + 12, 3, 33).fill(orange);
  pdf
    .font("Helvetica-Bold")
    .fontSize(13)
    .fillColor(charcoal)
    .text("Total faturado", 55, y + 21, { width: 225, lineBreak: false })
    .text(money.format(data.totalCents / 100), 313, y + 21, {
      align: "right",
      width: 228,
      lineBreak: false,
    });
  const pages = pdf.bufferedPageRange().count;
  for (let page = 0; page < pages; page++) {
    pdf.switchToPage(page);
    pdf.moveTo(left, 776).lineTo(551, 776).strokeColor("#dddddd").stroke();
    pdf
      .font("Helvetica")
      .fontSize(9)
      .fillColor(charcoal)
      .text("Faturamento de serviços • Não comprova pagamento", left, 787, { lineBreak: false })
      .text(`Página ${page + 1} de ${pages}`, 415, 787, {
        width: 136,
        align: "right",
        lineBreak: false,
      });
  }
  pdf.end();
  return buffer;
}
