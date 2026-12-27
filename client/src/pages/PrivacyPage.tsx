import { Link } from "wouter";
import { ArrowLeft, Mail } from "lucide-react";

export default function PrivacyPage() {
  return (
    <div className="min-h-screen bg-background">
      <div className="max-w-3xl mx-auto px-4 py-8">
        <Link href="/" className="inline-flex items-center gap-2 text-muted-foreground hover:text-foreground mb-8">
          <ArrowLeft className="h-4 w-4" />
          На главную
        </Link>

        <h1 className="text-3xl font-bold mb-8" data-testid="text-privacy-title">
          Политика конфиденциальности
        </h1>

        <div className="prose prose-neutral max-w-none space-y-8 text-foreground">
          <p>
            Сервис Rateus обрабатывает персональные данные пользователей в рамках работы интеграции 
            с платформой Altegio и связанных сервисов записи и обратной связи.
          </p>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">Какие данные мы получаем</h2>
            <p>В рамках интеграции с Altegio сервис может получать и обрабатывать:</p>
            <ul className="list-disc pl-6 space-y-2">
              <li>имя клиента</li>
              <li>номер телефона</li>
              <li>информацию о визите (дата, специалист)</li>
              <li>оценки и отзывы о специалистах</li>
              <li>технические данные, необходимые для корректной работы интеграции</li>
            </ul>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">Цели обработки данных</h2>
            <p>Данные используются исключительно для:</p>
            <ul className="list-disc pl-6 space-y-2">
              <li>сбора отзывов после визита</li>
              <li>формирования рейтингов специалистов</li>
              <li>отображения отзывов клиентам</li>
              <li>улучшения качества сервиса и пользовательского опыта</li>
              <li>работы автоматических уведомлений и ссылок для обратной связи</li>
            </ul>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">Анонимность и отображение данных</h2>
            <ul className="list-disc pl-6 space-y-2">
              <li>Пользователь может оставить отзыв анонимно</li>
              <li>При выборе анонимности имя пользователя не отображается специалисту и другим клиентам</li>
              <li>Отзывы могут временно учитываться ограниченно в рамках антифрод-механизмов</li>
            </ul>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">Сообщения в WhatsApp</h2>
            <p>
              Через WhatsApp Business Platform (Cloud API) компании Meta Platforms мы отправляем
              просьбы оценить специалиста, запросы на подтверждение визита и коды входа.
            </p>
            <p>
              Meta обрабатывает данные как поставщик услуги по доставке сообщений. У WhatsApp
              действуют собственные{" "}
              <a href="https://www.whatsapp.com/legal/business-data-processing-terms" className="text-primary underline">
                условия обработки данных
              </a>{" "}
              и{" "}
              <a href="https://www.whatsapp.com/legal/privacy-policy" className="text-primary underline">
                политика конфиденциальности
              </a>.
            </p>
            <p>
              Мы обрабатываем номер телефона, имя, текст отправляемого сообщения, включая ссылку,
              статусы доставки и входящие ответы клиента, например оценку или слово СТОП.
              Входящие сообщения мы храним 90 дней, после чего они автоматически удаляются.
            </p>
            <p>
              Чтобы отказаться от сообщений, ответьте СТОП на любое наше сообщение в WhatsApp.
              После этого мы больше не отправляем сообщения на этот номер.
            </p>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">Передача данных третьим лицам</h2>
            <p>
              Rateus не продаёт персональные данные. Из сторонних поставщиков данные обрабатывают
              только те, чьи услуги необходимы для работы сервиса:
            </p>
            <ul className="list-disc pl-6 space-y-2">
              <li>Meta — доставляет сообщения в WhatsApp</li>
              <li>Altegio — система онлайн-записи барбершопа, из которой мы получаем данные о визитах</li>
              <li>поставщики хостинга и базы данных — обеспечивают работу сервиса и хранение данных</li>
            </ul>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">Хранение и защита данных</h2>
            <p>
              Мы применяем разумные технические и организационные меры для защиты данных 
              от несанкционированного доступа, утраты или изменения.
            </p>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">Удаление данных</h2>
            <p>
              Чтобы удалить свои персональные данные, напишите на{" "}
              <a href="mailto:andreyplastun@gmail.com" className="text-primary underline">andreyplastun@gmail.com</a>.
              Укажите в письме номер телефона и имя, которые вы указали при визите.
              Мы рассмотрим запрос и удалим ваши данные.
            </p>
            <p>
              Если вы хотите только прекратить рассылку, ответьте СТОП в WhatsApp.
              Для удаления данных нужно отправить запрос по электронной почте.
            </p>
          </section>

          <section className="space-y-4">
            <h2 className="text-xl font-semibold">Контакты</h2>
            <p>
              По всем вопросам, связанным с обработкой данных и работой интеграции, 
              вы можете связаться с нами:
            </p>
            <p className="flex items-center gap-2">
              <Mail className="h-4 w-4 text-muted-foreground" />
              <a href="mailto:andreyplastun@gmail.com" className="text-primary hover:underline font-medium">
                andreyplastun@gmail.com
              </a>
            </p>
          </section>
        </div>

        <div className="mt-12 pt-8 border-t text-center text-sm text-muted-foreground">
          © 2026 Rateus. Все права защищены.
        </div>
      </div>
    </div>
  );
}
