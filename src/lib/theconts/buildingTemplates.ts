// The Conts — the approved templates of the other nine buildings (2026-12-28).
//
// All of them are already approved by Meta and were submitted by hand from the
// Templates page, so this file holds NO body copy and is NOT part of the starter
// set (submitStarterSet reads coreTemplates.ts only): nothing here can be sent
// to Meta for review again. It is only what the ERP-fired automations need: the
// automation name, the Meta template name and the {{n}} -> field order, which is
// the mapping saved for each template (connect.template_binding).
//
// `automationName` must equal the key in Conts-ERP functions/_lib/connectFields.ts
// (CONNECT_TEMPLATES) letter for letter. Which units get which wording is decided
// there, because only the ERP knows the unit of the stay.

import type { ContsVar } from "./coreTemplates";

export interface ContsBuildingTemplate {
  templateName: string;
  automationName: string;
  /** Who it is for, for the automation's description. */
  use: string;
  vars: readonly string[];
}

const LABELS: Record<string, string> = {
  full_name: "Name",
  unit_no: "Unit",
  mailbox: "Mailbox",
  mailbox_no: "Locker number",
  maindoor: "Door code",
  maindoor2: "Lockbox",
  wifi_username: "Wifi",
  wifi: "Wifi password",
  checkin_date: "Check-in",
  checkout_date: "Check-out",
};

const CHECKIN = ["full_name", "unit_no", "mailbox", "maindoor2", "wifi_username", "wifi"];
const CHECKIN_DOOR = ["full_name", "unit_no", "mailbox", "maindoor2", "maindoor", "wifi_username", "wifi"];
const CHECKOUT = ["full_name", "unit_no", "mailbox", "maindoor2"];
const CHECKOUT_NO_NAME = ["unit_no", "mailbox", "maindoor2"];
const NAME = ["full_name"];
const FACILITIES = ["full_name", "checkin_date", "checkout_date"];
const FACILITIES_UNIT = ["full_name", "unit_no", "checkin_date", "checkout_date"];
const LOCKER_CHECKIN = ["full_name", "unit_no", "mailbox_no", "mailbox", "wifi_username", "wifi"];
const LOCKER_CHECKIN_DOOR = ["full_name", "unit_no", "mailbox_no", "mailbox", "maindoor", "wifi_username", "wifi"];
const LOCKER_CHECKOUT = ["unit_no", "mailbox_no", "mailbox"];

const row = (automationName: string, templateName: string, vars: readonly string[], use: string): ContsBuildingTemplate => ({
  automationName: `The Conts ${automationName}`,
  templateName,
  vars,
  use,
});

export const THECONTS_BUILDING_TEMPLATES: readonly ContsBuildingTemplate[] = [
  // Agile shows the main door code BEFORE the lockbox code; every other building after it.
  row("Check-in (Agile)", "theconts_agile_checkin_v4", ["full_name", "unit_no", "mailbox", "maindoor", "maindoor2", "wifi_username", "wifi"], "Agile Bukit Bintang, all units"),
  row("Check-out (Agile)", "theconts_agile_checkout3", CHECKOUT, "Agile Bukit Bintang, all units"),
  row("Facilities (Agile)", "theconts_agile_facility_new", FACILITIES_UNIT, "Agile Bukit Bintang, all units"),

  row("Check-in (Arte)", "conts_arte_checkin_details", CHECKIN, "Arte Mont Kiara, all units"),
  row("Check-out (Arte)", "theconts_arte_checkout2", CHECKOUT, "Arte Mont Kiara, all units"),
  row("Facilities (Arte)", "theconts_arte_facility", FACILITIES, "Arte Mont Kiara, all units"),

  row("Check-in (Continew)", "theconts_continew_checkin1_v2", CHECKIN, "Continew, all units except B-33-02"),
  row("Check-in (Continew, main door code)", "theconts_continew_checkin1_maindoor", CHECKIN_DOOR, "Continew B-33-02"),
  row("Check-out (Continew, 2 sets)", "theconts_continew_checkout_202511", CHECKOUT_NO_NAME, "Continew, all units except B-16-05 (B) and B-17-05 (B)"),
  row("Check-out (Continew, 1 set)", "theconts_continew_co_160326", CHECKOUT_NO_NAME, "Continew B-16-05 (B) and B-17-05 (B)"),
  row("Facilities (Continew)", "theconts_continew_facility_new", NAME, "Continew, all units"),

  row("Check-in (Lavile)", "theconts_lavile_ci", CHECKIN, "Lavile, all units"),
  row("Check-out (Lavile)", "theconts_lavile_checkout", CHECKOUT, "Lavile, all units"),
  row("Facilities (Lavile)", "theconts_lavile_facility", FACILITIES, "Lavile, all units"),

  row("Check-in (M Vertica)", "theconts_mvertica_checkin_new", CHECKIN, "M Vertica, all units"),
  row("Check-out (M Vertica)", "theconts_mvertica_checkoutv2", CHECKOUT, "M Vertica, all units"),
  row("Facilities (M Vertica)", "theconts_mvertica_facility", FACILITIES_UNIT, "M Vertica, all units"),

  row("Check-in (Razak City)", "theconts_rc_checkin1", CHECKIN, "Razak City (RC), all units"),
  row("Check-out (Razak City)", "theconts_rc_checkout", CHECKOUT, "Razak City (RC), all units"),
  row("Facilities (Razak City)", "theconts_razak_facility_n", FACILITIES_UNIT, "Razak City (RC), all units"),

  row("Check-in (Star Residences)", "theconts_star_checkin4", CHECKIN_DOOR, "Star Residences One, all units"),
  row("Check-out (Star Residences)", "theconts_star_checkout3", CHECKOUT, "Star Residences One, all units"),
  row("Facilities (Star Residences)", "theconts_star_facility0804", FACILITIES, "Star Residences One, all units"),

  row("Check-in (UNO)", "theconts_uno_checkin", CHECKIN, "UNO, all units"),
  row("Check-out (UNO)", "theconts_uno_checkout_202511", CHECKOUT, "UNO, all units"),
  row("Facilities (UNO)", "theconts_uno_facility_n", FACILITIES_UNIT, "UNO, all units"),

  row("Check-in (Trion Tower A)", "theconts_trion_checkin_a", LOCKER_CHECKIN, "Trion KL tower A"),
  row("Check-in (Trion Tower B)", "theconts_trion_checkin_b", LOCKER_CHECKIN, "Trion KL tower B, except B-13-11 and B-52-05"),
  row("Check-in (Trion Tower B, bedroom code)", "theconts_trion_checkin_b1311", LOCKER_CHECKIN_DOOR, "Trion KL B-13-11"),
  row("Check-in (Trion Tower B, smart lock)", "theconts_trion_checkin_b_door", LOCKER_CHECKIN_DOOR, "Trion KL B-52-05"),
  row("Check-in (Trion Tower C)", "theconts_trion_checkin_c_new", LOCKER_CHECKIN, "Trion KL tower C, except C-16-08 and C-20-08"),
  row("Check-in (Trion Tower C, unit code)", "theconts_trion_checkin_c_unit", LOCKER_CHECKIN_DOOR, "Trion KL C-16-08 and C-20-08"),
  row("Check-out (Trion, 1 set)", "theconts_trion_checkout_1card", LOCKER_CHECKOUT, "Trion KL units that return 1 set"),
  row("Check-out (Trion, 2 sets)", "theconts_trion_checkout_2cards", LOCKER_CHECKOUT, "Trion KL units that return 2 sets"),
  row("Check-out (Trion, 3 sets)", "theconts_trion_checkout3_1", LOCKER_CHECKOUT, "Trion KL units that return 3 sets"),
  row("Check-out (Trion, 4 sets)", "theconts_trion_checkout4", LOCKER_CHECKOUT, "Trion KL units that return 4 sets"),
  row("Facilities (Trion Tower A and B)", "theconts_trion_facility_new", NAME, "Trion KL towers A and B"),
  row("Facilities (Trion Tower C)", "theconts_trion_facility_c", FACILITIES_UNIT, "Trion KL tower C"),
];

/** The send_template params: one {key} token per {{n}}, in order. */
export function buildingFlowParams(t: ContsBuildingTemplate): ContsVar["key"][] {
  return t.vars.map((key) => `{${key}}`);
}

/** Shown in the simulator, and in the inbox only when Meta's own list cannot
 *  give us the approved wording. A summary: the guest gets the approved text. */
export function buildingPreview(t: ContsBuildingTemplate): string {
  return [`${t.automationName} (template ${t.templateName})`, ...t.vars.map((key) => `${LABELS[key]}: {${key}}`)].join("\n");
}
