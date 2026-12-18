export type BookingGuardInput = {
  organizationId: string;
  slotOrganizationId: string;
  leadOrganizationId: string;
  leadConsentStatus: "unknown" | "granted" | "callback_requested" | "do_not_call";
  leadStatus: string;
  slotIsBooked: boolean;
  callOrganizationId?: string | null;
  callLeadId?: string | null;
  leadId: string;
};

export type GuardDecision = {
  allowed: boolean;
  reason: string;
};

export function canBookSlot(input: BookingGuardInput): GuardDecision {
  if (input.organizationId !== input.slotOrganizationId ||
      input.organizationId !== input.leadOrganizationId) {
    return { allowed: false, reason: "Cross-tenant booking rejected." };
  }
  if (input.callOrganizationId && input.callOrganizationId !== input.organizationId) {
    return { allowed: false, reason: "Call belongs to another organization." };
  }
  if (input.callLeadId && input.callLeadId !== input.leadId) {
    return { allowed: false, reason: "Call belongs to another lead." };
  }
  if (input.slotIsBooked) {
    return { allowed: false, reason: "Slot is already booked." };
  }
  if (input.leadStatus === "Do Not Call" ||
      input.leadConsentStatus === "do_not_call") {
    return { allowed: false, reason: "Do-not-call lead cannot be booked." };
  }
  if (!["granted", "callback_requested"].includes(input.leadConsentStatus)) {
    return { allowed: false, reason: "Verified booking consent is required." };
  }
  return { allowed: true, reason: "Booking guard passed." };
}

export function canCancelAppointment(input: {
  appointmentStatus: "confirmed" | "canceled" | "completed";
  organizationId: string;
  appointmentOrganizationId: string;
}): GuardDecision {
  if (input.organizationId !== input.appointmentOrganizationId) {
    return { allowed: false, reason: "Cross-tenant cancellation rejected." };
  }
  if (input.appointmentStatus === "completed") {
    return { allowed: false, reason: "Completed appointments cannot be canceled." };
  }
  if (input.appointmentStatus === "canceled") {
    return { allowed: false, reason: "Appointment is already canceled." };
  }
  return { allowed: true, reason: "Cancellation guard passed." };
}
