------------------------------- MODULE Turns -------------------------------
(***************************************************************************)
(* The web page's wait for a message's turn, per conversation (Router      *)
(* ruling #108).  The local end runs one turn at a time.  The page sends   *)
(* from the conversation on screen and remembers where from (state.ts      *)
(* submitted, sentFrom); the replies (ack, plain ack, turn started,        *)
(* completed, nack) and status come back in order, whatever the page shows *)
(* by then.  A reply ends the wait of the request it answers; the turn it  *)
(* starts is shown only in the conversation it runs in, and only there do  *)
(* its end and its refusal say anything.                                   *)
(*                                                                         *)
(* Variant "design" is the shipped one; "stale" lets a status that says no *)
(* turn runs come while one does (f04b4b0's status(), which read the turn *)
(* before its awaits); "r2turn" is c937fa5, which put an                  *)
(* old request's started turn and refusal on the screen of the moment, so  *)
(* its completed, coming for another conversation, never cleared it.      *)
(*                                                                         *)
(* Code map:                                                               *)
(*   Open      state.ts open_conv (drops the screen's turn and error)      *)
(*   Send      Composer.tsx send(), state.ts submitted                     *)
(*   Plain     state.ts submit_result with no turn: still waiting          *)
(*   Started   state.ts message "turn" (started)                           *)
(*   Completed state.ts message "turn" (completed, failed, ...)            *)
(*   Nack      state.ts submit_result not ok                               *)
(*   Idle      state.ts message "status" with turnRunning false            *)
(*   Busy      state.ts runBusy, which Composer.tsx send() obeys           *)
(*                                                                         *)
(* Assumption: the replies and status come in the order of the local     *)
(* end's state: Idle fires only while running = None.  StatusTrue states  *)
(* it.  The local end keeps it: status() reads the turn in the step that  *)
(* sends it, after every await (dispatch.ts status, Router ruling #113;   *)
(* test "a turn that starts while status waits on its parts").  The       *)
(* variant "stale" breaks it: the page then ends a turn that still runs.  *)
(*                                                                         *)
(* "a" is a conversation that exists (甲); "n" is the new conversation,     *)
(* whose visits the page tells apart (a reply follows only the visit it    *)
(* was sent from).                                                         *)
(***************************************************************************)
EXTENDS Naturals, TLC

CONSTANTS Variant

None == "none"
Slots == {"a", "n"}
NoPend == [from |-> None, here |-> FALSE, acked |-> FALSE]

VARIABLES
  view,     \* the conversation on screen
  pend,     \* the request waiting for its turn: [from, here, acked], or NoPend
  running,  \* the local end's turn: the conversation it runs in, or None
  shown,    \* the turn shown on screen: "none" or "started"
  err,      \* a refusal said on screen: the conversation it was for, or None
  told,     \* the last status said no turn runs, nothing sent or started since
  sends     \* sends so far (bounds the model)

vars == <<view, pend, running, shown, err, told, sends>>

Busy == pend # NoPend \/ shown = "started"

Init ==
  /\ view = "a" /\ pend = NoPend /\ running = None /\ shown = "none" /\ err = None
  /\ told = FALSE /\ sends = 0

(* The owner opens a conversation, or 新對話 again: another visit. *)
Open(c) ==
  /\ view' = c /\ shown' = "none" /\ err' = None
  /\ pend' = IF pend = NoPend THEN NoPend ELSE [pend EXCEPT !.here = FALSE]
  /\ UNCHANGED <<running, told, sends>>

Send ==
  /\ ~Busy /\ sends < 2
  /\ pend' = [from |-> view, here |-> TRUE, acked |-> FALSE]
  /\ sends' = sends + 1 /\ told' = FALSE /\ err' = None
  /\ UNCHANGED <<view, running, shown>>

Plain ==
  /\ pend # NoPend /\ ~pend.acked
  /\ pend' = [pend EXCEPT !.acked = TRUE]
  /\ UNCHANGED <<view, running, shown, err, told, sends>>

\* The turn is the screen's: the same conversation, or the visit of the new one it went from.
OnScreen(p) == p.from = view /\ (p.from = "a" \/ p.here)

Started ==
  /\ pend # NoPend /\ running = None
  /\ running' = pend.from /\ pend' = NoPend /\ told' = FALSE
  /\ shown' = IF OnScreen(pend) \/ Variant = "r2turn" THEN "started" ELSE shown
  /\ UNCHANGED <<view, err, sends>>

\* The turn's end speaks only to the conversation it ran in.
Completed ==
  /\ running # None /\ running' = None
  /\ shown' = IF running = view THEN "none" ELSE shown
  /\ UNCHANGED <<view, pend, err, told, sends>>

Nack ==
  /\ pend # NoPend /\ pend' = NoPend
  /\ err' = IF OnScreen(pend) \/ Variant = "r2turn" THEN pend.from ELSE err
  /\ UNCHANGED <<view, running, shown, told, sends>>

(* status with turnRunning false, sent once nothing runs: a started turn   *)
(* and a request acked are over.  A request not yet acked may still start. *)
Idle ==
  /\ (running = None \/ Variant = "stale")
  /\ told' = TRUE
  /\ IF Variant = "r2turn"
       THEN UNCHANGED <<shown, pend>>
       ELSE /\ shown' = "none"
            /\ pend' = IF pend # NoPend /\ pend.acked THEN NoPend ELSE pend
  /\ UNCHANGED <<view, running, err, sends>>

Next ==
  \/ \E c \in Slots : Open(c)
  \/ Send \/ Plain \/ Started \/ Completed \/ Nack \/ Idle

Spec == Init /\ [][Next]_vars

\* The screen shows a started turn only while that conversation's turn runs.
TurnOnItsConversation == shown = "started" => running = view

\* A refusal is said only in the conversation the message went from.
RefusalOnItsConversation == err = None \/ err = view

\* The page told that no turn runs, nothing started since: none runs (the order assumption).
StatusTrue == told => running = None

\* Once the local end says nothing runs and nothing waits, the screen can send.
NotStuck == (told /\ pend = NoPend) => ~Busy

TypeOK ==
  /\ view \in Slots /\ running \in Slots \cup {None} /\ shown \in {"none", "started"}
  /\ err \in Slots \cup {None}
=============================================================================
