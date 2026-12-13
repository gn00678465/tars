---------------------------- MODULE VoiceDrafts ----------------------------
(***************************************************************************)
(* Who owns the web page's unsent text while voice input runs.             *)
(*                                                                         *)
(* Each conversation keeps its own draft in memory (Composer).  A voice    *)
(* session writes only into the draft of the conversation it began in,    *)
(* and only while that conversation is on screen.  The new conversation   *)
(* has one draft slot; when its first message's ack names the new id, the *)
(* slot and the session follow it (a rename, not a leave).                 *)
(*                                                                         *)
(* Variant picks the design under check: "design" is the shipped one,     *)
(* "archive" is cc8c698 (archive/01-voice-stream-attempt2), and each       *)
(* "brkVn" breaks one rule so that its invariant can be seen failing.      *)
(*                                                                         *)
(* Draft text is abstract: a sequence of segments, <<"t", k>> for the k-th *)
(* typing and <<"v", s, n>> for session s's text (n = 1 while listening,  *)
(* 2 for voice.end's final text).  A session writes snapshot \o segment,   *)
(* as Composer splices the text heard into the text held at the press.    *)
(*                                                                         *)
(* Code map (each action names the code that does it):                     *)
(*   view, NewConv, OpenConv  App.tsx open(), state.ts open_conv           *)
(*   AckFollow, AckLate       state.ts submit_result / turn `follow`       *)
(*   ArchiveConv              state.ts leaveArchived, conv.list.result     *)
(*   OpenUnlisted             a reload's kept conversation, a notice's link *)
(*   ListHide, ListShow       conv.list.result's first CONV_LIST rows      *)
(*   drafts, Type, Erase, Send, Leave, prune   voice/drafts.ts             *)
(*   Press .. EndTimeout      voice/useVoice.ts                             *)
(*   Frame                    Composer.tsx caret effect                    *)
(***************************************************************************)
EXTENDS Naturals, Sequences, FiniteSets, TLC

CONSTANTS Variant, MaxSessions, MaxTyped, MaxNew, Archiving

None == "none"
Convs == {"c1", "c2"}
NewKey(i) == CASE i = 0 -> "n0" [] i = 1 -> "n1" [] i = 2 -> "n2" [] i = 3 -> "n3"
Keys == Convs \cup {NewKey(i) : i \in 0..MaxNew}
Sids == 1..MaxSessions
Archive == Variant = "archive"
Brk(v) == Variant = v

NoSess == [id |-> 0, owner |-> None, snap |-> <<>>, phase |-> "none",
           media |-> FALSE, ready |-> FALSE, stopSent |-> FALSE]
NoZombie == [id |-> 0, owner |-> None, snap |-> <<>>]

VARIABLES
  view,        \* the draft slot on screen: a conversation id or a new-conversation key
  newIdx,      \* archive: N in new-N, one more each 新對話
  listed,      \* conversations the list shows
  exists,      \* conversations on the local end, not archived
  everListed,  \* a3r1: conversations the list has shown since the page loaded
  pending,     \* the new conversation's first message went; its ack has not come
  created,     \* that message created c2
  composing,   \* an IME composition is open
  typed,       \* typings so far (bounds the model)
  drafts,      \* [Keys -> Seq(segment)]
  live,        \* the socket is open and the local end online
  sess,        \* the page's voice session (useVoice), NoSess when none
  nextSid,
  srv,         \* [Sids -> {"none","open","ready","closed"}] the local end's side
  mic, ctx,    \* the microphone's tracks, the AudioContext
  caretReq,    \* a caret move asked for by voice.end done, run on the next frame
  dangling,    \* a flush still running for a session that is over
  zombie,      \* brkV2/brkV6: a session left behind that still writes
  \* ghosts for the invariants: the history the rules talk about
  origin,      \* [Sids -> Keys \cup {None}] where each session began (follows a rename)
  left,        \* [Sids -> BOOLEAN] the page left the session's conversation
  frozen,      \* [Sids -> Seq] the origin's draft when the page left it
  stops,       \* [Sids -> Nat] voice.stop messages sent
  sentSegs,    \* [Keys -> SUBSET segment] what Send took from each slot
  caretAt,     \* this step's caret move: <<asked-for slot, slot on screen>>, or <<>>
  expect,      \* this step's done write: <<slot, draft it must hold>>, or <<>>
  xtalk,       \* this step: a message for one session changed another
  interrupted, \* this step: a rename ended the session
  discOk,      \* this step: a disconnect kept every draft and sent no stop
  dropped      \* this step: a draft lost its text by neither Send nor Erase

ui == <<view, newIdx, listed, exists, everListed, pending, created, composing, typed>>
vc == <<live, sess, nextSid, srv, mic, ctx, caretReq, dangling, zombie>>
gh == <<origin, left, frozen, stops, sentSegs>>
st == <<caretAt, expect, xtalk, interrupted, discOk, dropped>>
vars == <<ui, drafts, vc, gh, st>>

NewSlot == IF Archive THEN NewKey(newIdx) ELSE "n0"
IsNew(k) == k \in {NewKey(i) : i \in 0..MaxNew}
Active == sess.id # 0
Voicing == Active
Seg(s, n) == <<"v", s, n>>
Range(q) == {q[i] : i \in 1..Len(q)}

\* A slot the page can show again: on screen, in the list, or the one new slot.
Reachable(k) == k = view \/ k \in listed \/ (~Archive /\ k = "n0")
HeldReachable == \E k \in Keys : drafts[k] # <<>> /\ Reachable(k)

\* Composer's onDraft: a reachable draft held, or a session under way.  The pull does nothing
\* then.  cc8c698 and a3r1 (aa3e8c1) count every draft held.
PullBlocked ==
  IF Archive \/ Variant = "a3r1"
    THEN (\E k \in Keys : drafts[k] # <<>>) \/ Voicing
    ELSE HeldReachable \/ Voicing

\* everListed only matters to a3r1; elsewhere it stays put to keep the state space small.
Seen(e) == IF Variant = "a3r1" THEN e ELSE everListed

StepCore == /\ caretAt' = <<>> /\ expect' = <<>> /\ xtalk' = FALSE
            /\ interrupted' = FALSE /\ discOk' = TRUE
StepReset == StepCore /\ dropped' = FALSE

Init ==
  /\ view = "n0" /\ newIdx = 0 /\ listed = {"c1"} /\ exists = {"c1"} /\ everListed = {"c1"}
  /\ pending = FALSE /\ created = FALSE
  /\ composing = FALSE /\ typed = 0
  /\ drafts = [k \in Keys |-> <<>>]
  /\ live = TRUE /\ sess = NoSess /\ nextSid = 1 /\ srv = [s \in Sids |-> "none"]
  /\ mic = FALSE /\ ctx = FALSE /\ caretReq = None /\ dangling = 0 /\ zombie = NoZombie
  /\ origin = [s \in Sids |-> None] /\ left = [s \in Sids |-> FALSE]
  /\ frozen = [s \in Sids |-> <<>>] /\ stops = [s \in Sids |-> 0]
  /\ sentSegs = [k \in Keys |-> {}]
  /\ caretAt = <<>> /\ expect = <<>> /\ xtalk = FALSE /\ interrupted = FALSE /\ discOk = TRUE
  /\ dropped = FALSE

-----------------------------------------------------------------------------
(* Leaving the conversation on screen ends the session in it (useVoice     *)
(* abandon): voice.stop once if the socket is open, tracks and context    *)
(* closed, and no later message of it is taken.  brkV1 keeps it running.  *)
LeaveVoice ==
  IF Active /\ ~Brk("V1") THEN
    /\ sess' = NoSess /\ mic' = FALSE /\ ctx' = FALSE
    /\ stops' = IF live /\ ~sess.stopSent THEN [stops EXCEPT ![sess.id] = @ + 1] ELSE stops
    /\ left' = [left EXCEPT ![sess.id] = TRUE]
    /\ frozen' = [frozen EXCEPT ![sess.id] = drafts[sess.owner]]
    /\ dangling' = IF sess.phase = "flushing" THEN sess.id ELSE dangling
    /\ zombie' = IF Brk("V2") \/ Brk("V6")
                   THEN [id |-> sess.id, owner |-> sess.owner, snap |-> sess.snap]
                   ELSE zombie
  ELSE UNCHANGED <<sess, mic, ctx, stops, left, frozen, dangling, zombie>>

(* Drafts are kept: only Send and Erase empty one (V4).  a3r1 (aa3e8c1)    *)
(* took a conversation gone from the list for archived and dropped its     *)
(* draft off screen; brkV4 drops every unlisted draft off screen.          *)
Prune(to, l) ==
  /\ drafts' =
       CASE Variant = "a3r1" ->
              [k \in Keys |-> IF k \in everListed \ l /\ k # to THEN <<>> ELSE drafts[k]]
         [] Brk("V4") ->
              [k \in Keys |-> IF k \notin l /\ k # to /\ ~IsNew(k) THEN <<>> ELSE drafts[k]]
         [] OTHER -> drafts
  /\ dropped' = \E k \in Keys : drafts[k] # <<>> /\ drafts'[k] = <<>>

Leave(to, l) ==
  /\ view' = to /\ listed' = l /\ composing' = FALSE
  /\ LeaveVoice
  /\ Prune(to, l)

(* The user opens another conversation from the list. *)
OpenConv(c) ==
  /\ c \in listed /\ c # view
  /\ Leave(c, listed)
  /\ UNCHANGED <<newIdx, exists, everListed, pending, created, typed, live, nextSid, srv, caretReq,
                 sentSegs, origin>>
  /\ StepCore

(* A conversation not in the list opened: the one a reload kept, or a      *)
(* notice's link past the list's first page.                               *)
OpenUnlisted(c) ==
  /\ c \in exists \ listed /\ c # view
  /\ Leave(c, listed)
  /\ UNCHANGED <<newIdx, exists, everListed, pending, created, typed, live, nextSid, srv, caretReq,
                 sentSegs, origin>>
  /\ StepCore

(* 新對話.  The design has one new slot; cc8c698 makes new-N+1 each time. *)
NewConv ==
  /\ IF Archive
       THEN /\ newIdx < MaxNew /\ newIdx' = newIdx + 1
            /\ Leave(NewKey(newIdx + 1), listed)
       ELSE /\ view # "n0" /\ newIdx' = newIdx
            /\ Leave("n0", listed)
  /\ UNCHANGED <<exists, everListed, pending, created, typed, live, nextSid, srv, caretReq,
                 sentSegs, origin>>
  /\ StepCore

(* A listed conversation is archived, here or elsewhere: it leaves the     *)
(* list, and the page on it goes to the new slot (leaveArchived).          *)
ArchiveConv(c) ==
  /\ Archiving /\ c \in listed
  /\ exists' = exists \ {c}
  /\ IF view = c
       THEN Leave(NewSlot, listed \ {c})
       ELSE /\ listed' = listed \ {c} /\ Prune(view, listed \ {c})
            /\ UNCHANGED <<view, composing, sess, mic, ctx, stops, left, frozen, dangling, zombie>>
  /\ UNCHANGED <<newIdx, everListed, pending, created, typed, live, nextSid, srv, caretReq,
                 sentSegs, origin>>
  /\ StepCore

(* The list shows only the CONV_LIST most recent: a newer conversation     *)
(* pushes one out, and one with a new message comes back (App.tsx asks for *)
(* conv.list after each turn).                                             *)
ListHide(c) ==
  /\ c \in listed /\ listed' = listed \ {c}
  /\ Prune(view, listed')
  /\ UNCHANGED <<view, newIdx, exists, everListed, pending, created, composing, typed, vc, gh>>
  /\ StepCore

ListShow(c) ==
  /\ c \in exists \ listed
  /\ listed' = listed \cup {c} /\ everListed' = Seen(everListed \cup {c})
  /\ UNCHANGED <<view, newIdx, exists, pending, created, composing, typed, drafts, vc, gh>>
  /\ StepReset

Rename(k) == IF k = view THEN "c2" ELSE k

(* The ack of the new conversation's first message names c2 while the page *)
(* is on a new slot: the page follows it.  It is the same conversation, so *)
(* the slot's draft and the session move with it.  cc8c698 (and brkV3)    *)
(* takes it for a leave.                                                   *)
AckFollow ==
  /\ pending /\ IsNew(view)
  /\ pending' = FALSE /\ created' = TRUE /\ exists' = exists \cup {"c2"}
  /\ IF Archive \/ Brk("V3")
       THEN /\ Leave("c2", listed)
            /\ UNCHANGED <<origin, sentSegs>>
       ELSE /\ view' = "c2" /\ listed' = listed /\ composing' = composing /\ dropped' = FALSE
            /\ drafts' = [drafts EXCEPT !["c2"] = drafts[view], ![view] = <<>>]
            /\ sess' = IF Active THEN [sess EXCEPT !.owner = Rename(@)] ELSE sess
            /\ zombie' = [zombie EXCEPT !.owner = Rename(@)]
            /\ origin' = [s \in Sids |-> Rename(origin[s])]
            /\ sentSegs' = [sentSegs EXCEPT !["c2"] = @ \cup sentSegs[view]]
            /\ UNCHANGED <<mic, ctx, stops, left, frozen, dangling>>
  /\ UNCHANGED <<newIdx, everListed, typed, live, nextSid, srv, caretReq>>
  /\ caretAt' = <<>> /\ expect' = <<>> /\ xtalk' = FALSE /\ discOk' = TRUE
  /\ interrupted' = (Active /\ ~(sess'.id = sess.id))

(* The same ack after the page moved off the new slot. *)
AckLate ==
  /\ pending /\ ~IsNew(view)
  /\ pending' = FALSE /\ created' = TRUE /\ exists' = exists \cup {"c2"}
  /\ UNCHANGED <<view, newIdx, listed, everListed, composing, typed, drafts, vc, gh>>
  /\ StepReset

(* A page load: memory is gone, the local end closes the old socket's    *)
(* sessions, the list comes again.                                        *)
Reload ==
  /\ view' = "n0" /\ newIdx' = 0 /\ composing' = FALSE
  /\ exists' = IF pending THEN exists \cup {"c2"} ELSE exists
  /\ listed' = exists' /\ everListed' = Seen(exists')
  /\ created' = (created \/ pending) /\ pending' = FALSE
  /\ drafts' = [k \in Keys |-> <<>>]
  /\ live' = TRUE /\ sess' = NoSess /\ srv' = [s \in Sids |-> IF srv[s] = "none" THEN "none" ELSE "closed"]
  /\ mic' = FALSE /\ ctx' = FALSE /\ caretReq' = None /\ dangling' = 0 /\ zombie' = NoZombie
  /\ left' = IF Active THEN [left EXCEPT ![sess.id] = TRUE] ELSE left
  /\ frozen' = IF Active THEN [frozen EXCEPT ![sess.id] = <<>>] ELSE frozen
  /\ UNCHANGED <<typed, nextSid, origin, stops, sentSegs>>
  /\ StepReset

(* The composer unmounts (the plugin or scripts page) and comes back: its *)
(* drafts are dropped and its session ends as on a leave.                 *)
Unmount ==
  /\ drafts' = [k \in Keys |-> <<>>] /\ composing' = FALSE
  /\ IF Active
       THEN /\ sess' = NoSess /\ mic' = FALSE /\ ctx' = FALSE
            /\ stops' = IF live /\ ~sess.stopSent THEN [stops EXCEPT ![sess.id] = @ + 1] ELSE stops
            /\ left' = [left EXCEPT ![sess.id] = TRUE]
            /\ frozen' = [frozen EXCEPT ![sess.id] = <<>>]
            /\ dangling' = IF sess.phase = "flushing" THEN sess.id ELSE dangling
       ELSE UNCHANGED <<sess, mic, ctx, stops, left, frozen, dangling>>
  /\ caretReq' = None /\ zombie' = NoZombie
  /\ UNCHANGED <<view, newIdx, listed, exists, everListed, pending, created, typed, live, nextSid,
                 srv, origin, sentSegs>>
  /\ StepReset

-----------------------------------------------------------------------------
(* The text box.  It is read-only while a session runs. *)
Type ==
  /\ ~Voicing /\ typed < MaxTyped
  /\ typed' = typed + 1
  /\ drafts' = [drafts EXCEPT ![view] = @ \o <<<<"t", typed + 1>>>>]
  /\ UNCHANGED <<view, newIdx, listed, exists, everListed, pending, created, composing, vc, gh>>
  /\ StepReset

Erase ==
  /\ ~Voicing /\ drafts[view] # <<>>
  /\ drafts' = [drafts EXCEPT ![view] = <<>>]
  /\ UNCHANGED <<ui, vc, gh>>
  /\ StepReset

CompStart ==
  /\ ~Voicing /\ ~composing /\ composing' = TRUE
  /\ UNCHANGED <<view, newIdx, listed, exists, everListed, pending, created, typed, drafts, vc, gh>>
  /\ StepReset

CompEnd ==
  /\ composing /\ composing' = FALSE
  /\ UNCHANGED <<view, newIdx, listed, exists, everListed, pending, created, typed, drafts, vc, gh>>
  /\ StepReset

(* 送出: not while a session runs, an IME composes, or a message is on its way. *)
Send ==
  /\ ~Voicing /\ ~composing /\ ~pending /\ drafts[view] # <<>>
  /\ ~(IsNew(view) /\ created)
  /\ drafts' = [drafts EXCEPT ![view] = <<>>]
  /\ sentSegs' = [sentSegs EXCEPT ![view] = @ \cup Range(drafts[view])]
  /\ pending' = IsNew(view)
  /\ UNCHANGED <<view, newIdx, listed, exists, everListed, created, composing, typed, vc, origin,
                 left, frozen, stops>>
  /\ StepReset

-----------------------------------------------------------------------------
(* The microphone button.  The AudioContext is made in the press. *)
Press ==
  /\ live /\ ~Active /\ nextSid <= MaxSessions
  /\ sess' = [id |-> nextSid, owner |-> view, snap |-> drafts[view], phase |-> "run",
              media |-> FALSE, ready |-> FALSE, stopSent |-> FALSE]
  /\ nextSid' = nextSid + 1
  /\ srv' = [srv EXCEPT ![nextSid] = "open"]
  /\ ctx' = TRUE /\ composing' = FALSE
  /\ origin' = [origin EXCEPT ![nextSid] = view]
  /\ UNCHANGED <<view, newIdx, listed, exists, everListed, pending, created, typed, drafts, live,
                 mic, caretReq, dangling, zombie, left, frozen, stops, sentSegs>>
  /\ StepReset

(* getUserMedia answers. *)
MicAllow ==
  /\ Active /\ ~sess.media /\ sess.phase = "run"
  /\ sess' = [sess EXCEPT !.media = TRUE] /\ mic' = TRUE
  /\ UNCHANGED <<ui, drafts, live, nextSid, srv, ctx, caretReq, dangling, zombie, gh>>
  /\ StepReset

EndSession(keepStops) ==
  /\ sess' = NoSess
  /\ mic' = (Brk("V5") /\ mic) /\ ctx' = (Brk("V5") /\ ctx)
  /\ stops' = keepStops

MicDeny ==
  /\ Active /\ ~sess.media /\ sess.phase = "run"
  /\ EndSession(IF live THEN [stops EXCEPT ![sess.id] = @ + 1] ELSE stops)
  /\ UNCHANGED <<ui, drafts, live, nextSid, srv, caretReq, dangling, zombie,
                 origin, left, frozen, sentSegs>>
  /\ StepReset

(* 停止: the worklet flushes its last part, then voice.stop goes. *)
Stop ==
  /\ Active /\ sess.phase = "run"
  /\ sess' = [sess EXCEPT !.phase = "flushing"]
  /\ UNCHANGED <<ui, drafts, live, nextSid, srv, mic, ctx, caretReq, dangling, zombie, gh>>
  /\ StepReset

FlushDone ==
  /\ Active /\ sess.phase = "flushing"
  /\ mic' = FALSE /\ ctx' = FALSE
  /\ IF live
       THEN /\ sess' = [sess EXCEPT !.phase = "waitEnd", !.stopSent = TRUE]
            /\ stops' = [stops EXCEPT ![sess.id] = @ + 1]
       ELSE /\ sess' = NoSess /\ stops' = stops
  /\ UNCHANGED <<ui, drafts, live, nextSid, srv, caretReq, dangling, zombie,
                 origin, left, frozen, sentSegs>>
  /\ StepReset

(* The flush of a session already over finishes: nothing (brkV5s sends again). *)
DanglingFlush ==
  /\ dangling # 0
  /\ dangling' = 0
  /\ stops' = IF Brk("V5s") THEN [stops EXCEPT ![dangling] = @ + 1] ELSE stops
  /\ UNCHANGED <<ui, drafts, live, sess, nextSid, srv, mic, ctx, caretReq, zombie,
                 origin, left, frozen, sentSegs>>
  /\ StepReset

(* No voice.end within END_WAIT_MS of voice.stop. *)
EndTimeout ==
  /\ Active /\ sess.phase = "waitEnd"
  /\ EndSession(stops)
  /\ UNCHANGED <<ui, drafts, live, nextSid, srv, caretReq, dangling, zombie,
                 origin, left, frozen, sentSegs>>
  /\ StepReset

Disconnect ==
  /\ live /\ live' = FALSE
  /\ srv' = [s \in Sids |-> IF srv[s] \in {"open", "ready"} THEN "closed" ELSE srv[s]]
  /\ IF Active
       THEN EndSession(IF Brk("V8d") THEN [stops EXCEPT ![sess.id] = @ + 1] ELSE stops)
       ELSE UNCHANGED <<sess, mic, ctx, stops>>
  /\ UNCHANGED <<ui, drafts, nextSid, caretReq, dangling, zombie, origin, left, frozen, sentSegs>>
  /\ caretAt' = <<>> /\ expect' = <<>> /\ xtalk' = FALSE /\ interrupted' = FALSE
  /\ discOk' = (drafts' = drafts /\ stops' = stops) /\ dropped' = FALSE

Reconnect ==
  /\ ~live /\ live' = TRUE
  /\ UNCHANGED <<ui, drafts, sess, nextSid, srv, mic, ctx, caretReq, dangling, zombie, gh>>
  /\ StepReset

-----------------------------------------------------------------------------
(* The local end answers a session; the page takes the message only for   *)
(* its session under way (useVoice message()).                            *)

WriteKey == IF Brk("V1") THEN view ELSE sess.owner

\* One message for session s reaches the page: what it does to sess and drafts.
Take(s, kind) ==
  IF Active /\ sess.id = s THEN
    CASE kind = "nack" ->
           /\ EndSession(stops) /\ UNCHANGED <<drafts, caretReq>> /\ expect' = <<>>
      [] kind = "ready" ->
           /\ sess' = [sess EXCEPT !.ready = TRUE]
           /\ UNCHANGED <<drafts, mic, ctx, stops, caretReq>> /\ expect' = <<>>
      [] kind = "text" ->
           /\ drafts' = [drafts EXCEPT ![WriteKey] = sess.snap \o <<Seg(s, 1)>>]
           /\ UNCHANGED <<sess, mic, ctx, stops, caretReq>> /\ expect' = <<>>
      [] kind = "done" ->
           LET d == IF Brk("V8") THEN <<Seg(s, 2)>> ELSE sess.snap \o <<Seg(s, 2)>>
           IN /\ drafts' = [drafts EXCEPT ![WriteKey] = d]
              /\ caretReq' = WriteKey
              /\ EndSession(stops)
              /\ expect' = <<sess.owner, sess.snap \o <<Seg(s, 2)>>>>
      [] kind = "empty" ->
           /\ EndSession(stops) /\ UNCHANGED <<drafts, caretReq>> /\ expect' = <<>>
      [] kind = "failed" ->
           /\ EndSession(stops) /\ UNCHANGED <<drafts, caretReq>> /\ expect' = <<>>
  ELSE IF zombie.id = s /\ ((Brk("V2") /\ kind \in {"text", "done"}) \/ (Brk("V6") /\ kind = "done")) THEN
    /\ drafts' = [drafts EXCEPT ![zombie.owner] = zombie.snap \o <<Seg(s, IF kind = "done" THEN 2 ELSE 1)>>]
    /\ UNCHANGED <<sess, mic, ctx, stops, caretReq>> /\ expect' = <<>>
  ELSE IF Brk("V2x") /\ Active /\ kind \in {"nack", "failed", "done", "empty"} THEN
    /\ EndSession(stops) /\ UNCHANGED <<drafts, caretReq>> /\ expect' = <<>>
  ELSE
    /\ UNCHANGED <<sess, drafts, mic, ctx, stops, caretReq>> /\ expect' = <<>>

Deliver(s, kind, to) ==
  /\ srv' = [srv EXCEPT ![s] = to]
  /\ Take(s, kind)
  /\ UNCHANGED <<ui, live, nextSid, dangling, zombie, origin, left, frozen, sentSegs>>
  /\ caretAt' = <<>> /\ interrupted' = FALSE /\ discOk' = TRUE /\ dropped' = FALSE
  /\ xtalk' = (Active /\ sess.id # s /\ sess' # sess)

SrvNack(s) == srv[s] = "open" /\ Deliver(s, "nack", "closed")
SrvReady(s) == srv[s] = "open" /\ Deliver(s, "ready", "ready")
SrvText(s) == srv[s] = "ready" /\ Deliver(s, "text", "ready")
SrvEnd(s, kind) ==
  /\ (srv[s] = "ready" \/ (srv[s] = "open" /\ kind = "failed"))
  /\ Deliver(s, kind, "closed")

(* The frame after a done write: the caret goes after the text, only in    *)
(* the conversation it was asked for and only if that is on screen.        *)
Frame ==
  /\ caretReq # None
  /\ caretReq' = None
  /\ caretAt' = IF caretReq = view \/ Brk("V7") THEN <<caretReq, view>> ELSE <<>>
  /\ UNCHANGED <<ui, drafts, live, sess, nextSid, srv, mic, ctx, dangling, zombie, gh>>
  /\ expect' = <<>> /\ xtalk' = FALSE /\ interrupted' = FALSE /\ discOk' = TRUE /\ dropped' = FALSE

Next ==
  \/ \E c \in Convs : OpenConv(c) \/ OpenUnlisted(c) \/ ArchiveConv(c) \/ ListHide(c) \/ ListShow(c)
  \/ NewConv \/ AckFollow \/ AckLate \/ Reload \/ Unmount
  \/ Type \/ Erase \/ CompStart \/ CompEnd \/ Send
  \/ Press \/ MicAllow \/ MicDeny \/ Stop \/ FlushDone \/ DanglingFlush \/ EndTimeout
  \/ Disconnect \/ Reconnect \/ Frame
  \/ \E s \in Sids : SrvNack(s) \/ SrvReady(s) \/ SrvText(s)
                     \/ \E k \in {"done", "empty", "failed"} : SrvEnd(s, k)

Spec == Init /\ [][Next]_vars

-----------------------------------------------------------------------------

VoiceSegs(s, d) == {d[i] : i \in {j \in 1..Len(d) : d[j][1] = "v" /\ d[j][2] = s}}

\* V1 Text heard only lands in the draft of the conversation the session began in.
V1_OriginOnly ==
  \A k \in Keys : \A i \in 1..Len(drafts[k]) :
    drafts[k][i][1] = "v" => origin[drafts[k][i][2]] = k

\* V2 Once the page left the session's conversation, nothing of that session changes any draft.
V2_FrozenAfterLeave ==
  \A s \in Sids : left[s] => \A k \in Keys : VoiceSegs(s, drafts[k]) \subseteq Range(frozen[s])

\* V2 A message for one session never changes another session.
V2_NoCrossTalk == ~xtalk

\* V2/V3 A session under way is always the one for the conversation on screen.
SessionOnScreen == Active => sess.owner = view

\* V3 A rename (new slot -> conversation id) does not end the session.
V3_RenameKeepsVoice == ~interrupted

\* V4 A leave, a list change or an archive never empties a draft: only Send and Erase do.
V4_KeepDrafts == ~dropped

\* V4 The pull is held exactly when a draft the page can show again is unsent, or voice runs.
V4_PullGuard == PullBlocked <=> (HeldReachable \/ Voicing)

\* V5 At most one voice.stop per session.
V5_StopOnce == \A s \in Sids : stops[s] <= 1

\* V5 With no session under way, the microphone and the AudioContext are released.
V5_Released == ~Active => (~mic /\ ~ctx)

\* V6 What Send took never comes back into that slot.
V6_SentStaysGone == \A k \in Keys : Range(drafts[k]) \cap sentSegs[k] = {}

\* V7 The caret only moves in the conversation on screen, for its own text.
V7_CaretOnScreen == caretAt = <<>> \/ caretAt[1] = caretAt[2]

\* V8 voice.end done in the origin writes snapshot + final text.
V8_DoneWritesSnapshotAndFinal == expect = <<>> \/ drafts[expect[1]] = expect[2]

\* V8 A disconnect alone keeps the text and sends no voice.stop.
V8_DisconnectKeeps == discOk

TypeOK ==
  /\ view \in Keys /\ listed \subseteq exists /\ sess.phase \in {"none", "run", "flushing", "waitEnd"}
  /\ \A s \in Sids : srv[s] \in {"none", "open", "ready", "closed"}
=============================================================================
