-- Alexa birthday greetings: the front desk sets the guest's birthday date on the booking; the Echo wishes happy birthday once that day.
alter table public.bookings add column if not exists birthday_on date;
alter table public.bookings add column if not exists birthday_greeted_on date;
