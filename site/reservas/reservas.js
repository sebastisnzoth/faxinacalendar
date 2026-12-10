'use strict';
const form=document.querySelector('#reserva');
const status=document.querySelector('#status');
function message(){
  const d=Object.fromEntries(new FormData(form));
  if(!d.cliente.trim()){status.textContent='Informe o nome do cliente.';return null;}
  if(d.inicio&&d.fim&&d.fim<=d.inicio){status.textContent='O horário final deve ser posterior ao inicial.';return null;}
  const date=d.data?d.data.split('-').reverse().join('/'):'A confirmar';
  return ['NOVA RESERVA — BERTHA','Cliente: '+d.cliente.trim(),'Data: '+date,'Início: '+(d.inicio||'A confirmar'),'Fim: '+(d.fim||'A confirmar'),'Endereço: '+(d.endereco.trim()||'A confirmar'),'Tipo: '+d.tipo,'Estado: Pendente de confirmação','Observações: '+(d.obs.trim()||'—')].join('\n');
}
form.addEventListener('submit',event=>{event.preventDefault();const text=message();if(!text)return;status.textContent='Escolha o administrador no WhatsApp e confirme o envio. A reserva ainda não foi registrada na agenda.';window.location.assign('https://wa.me/?text='+encodeURIComponent(text));});
document.querySelector('#copiar').addEventListener('click',async()=>{if(!form.reportValidity())return;const text=message();if(!text)return;try{await navigator.clipboard.writeText(text);status.textContent='Reserva copiada. Cole a mensagem no WhatsApp.';}catch{status.textContent='Não foi possível copiar. Use Enviar pelo WhatsApp.';}});
