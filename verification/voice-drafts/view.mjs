// Plain words for the statechart skill's charts and bug paths of VoiceDrafts.tla.
const slot = (k) => (k === "c1" ? "對話甲" : k === "c2" ? "新建的對話" : `新對話（${k}）`);
const where = (v) => (v.page === "away" ? `${slot(v.view)}（在腳本頁）` : slot(v.view));

export const title = "語音與各對話草稿";

export const state = (v) => {
  const voice =
    v.sess.id === 0
      ? "沒有語音"
      : v.sess.phase === "run"
        ? "語音進行中"
        : v.sess.phase === "flushing"
          ? "停止中（送出最後一段）"
          : "停止中（等定稿）";
  return { 畫面: where(v), 語音: voice };
};

const said = {
  OpenConv: "你從清單打開另一個對話",
  OpenUnlisted: "你打開一個不在清單裡的對話（重新載入回到它，或從通知打開）",
  ListHide: "較新的對話把一個對話擠出清單",
  ListShow: "一個對話因為有新訊息回到清單",
  NewConv: "你按「新對話」",
  ArchiveConv: "一個對話被封存，從清單消失",
  Ack: "送出的訊息的 ack 或 turn.started 帶回對話 id",
  Reload: "頁面重新載入",
  PageAway: "你打開待核可腳本或外掛頁（輸入框卸載）",
  PageBack: "你從那一頁回到對話（輸入框掛回）",
  Render: "輸入框在下一次 render 才知道畫面換了",
  Type: "你打字",
  Erase: "你清空輸入框",
  CompStart: "輸入法開始組字",
  CompEnd: "輸入法組字結束",
  Send: "你按送出",
  Press: "你按麥克風",
  MicAllow: "瀏覽器允許麥克風",
  MicDeny: "瀏覽器拒絕麥克風",
  Stop: "你按停止",
  FlushDone: "最後一段音訊送完，送出 voice.stop",
  DanglingFlush: "已結束的 session 的 flush 才完成",
  EndTimeout: "等 voice.end 逾時",
  Disconnect: "連線中斷",
  Reconnect: "重新連線",
  Frame: "下一個畫面更新，游標移到文字後",
  SrvNack: "本機端拒絕 voice.start",
  SrvReady: "本機端回 voice.ready",
  SrvText: "本機端送來轉寫文字",
  SrvEnd: "本機端送來 voice.end",
};

export const step = (action) => said[action.split(/[(\s]/)[0]] ?? action;
